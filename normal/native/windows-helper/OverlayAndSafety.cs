using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

namespace OpenCuaHelper
{
    internal sealed class OverlayAndSafety : IDisposable
    {
        private readonly bool _enabled;
        private readonly object _turnSync = new object();
        private Dictionary<string, object> _activeTurn;
        private Thread _uiThread;
        private ManualResetEventSlim _ready;
        private ApplicationContext _context;
        private StatusPillForm _pill;
        private IntPtr _keyboardHook = IntPtr.Zero;
        private NativeMethods.LowLevelKeyboardProc _hookProc;
        private volatile bool _overlayVisible;
        private volatile bool _disposed;

        internal OverlayAndSafety(bool enabled)
        {
            _enabled = enabled;
            _hookProc = KeyboardHookCallback;
            _ready = new ManualResetEventSlim(false);
            _uiThread = new Thread(UiThreadMain);
            _uiThread.IsBackground = true;
            _uiThread.SetApartmentState(ApartmentState.STA);
            _uiThread.Name = "open-cua-overlay";
            _uiThread.Start();
            if (!_ready.Wait(5000)) Program.Log("overlay thread did not signal readiness");
        }

        internal void BeginTurn(Dictionary<string, object> meta)
        {
            lock (_turnSync)
            {
                _activeTurn = new Dictionary<string, object>(meta);
            }
            ShowOverlay();
        }

        internal void EndTurn()
        {
            lock (_turnSync)
            {
                _activeTurn = null;
            }
            HideOverlay();
        }

        internal bool OverlayActive { get { return _overlayVisible; } }
        internal bool EscapeHookInstalled { get { return _keyboardHook != IntPtr.Zero; } }

        internal object GetDiagnosticState()
        {
            Dictionary<string, object> activeCopy = null;
            lock (_turnSync)
            {
                if (_activeTurn != null) activeCopy = new Dictionary<string, object>(_activeTurn);
            }
            return new Dictionary<string, object>
            {
                { "pid", Process.GetCurrentProcess().Id },
                { "parentPid", Program.ParentPid == 0 ? null : (object)Program.ParentPid },
                { "dpiAwareness", DpiAndCoords.Awareness },
                { "snapshotRevision", Program.Capture == null ? 0 : Program.Capture.SnapshotRevision },
                { "accessibilityRevision", Program.Accessibility == null ? 0 : Program.Accessibility.AccessibilityRevision },
                { "cachedWindows", Program.Capture == null ? 0 : Program.Capture.CachedWindowCount },
                { "cachedScreenshots", Program.Capture == null ? 0 : Program.Capture.CachedScreenshotCount },
                { "activeTurn", activeCopy },
                { "overlayActive", OverlayActive },
                { "escapeHookInstalled", EscapeHookInstalled },
                { "desktopLocked", InputEngine.DesktopLocked() },
                { "lastInvalidationReason", Program.Capture == null ? null : Program.Capture.LastInvalidationReason }
            };
        }

        public void Dispose()
        {
            if (_disposed) return;
            _disposed = true;
            try
            {
                RunOnUiThread(delegate
                {
                    UninstallHook();
                    HideOverlayCore();
                    if (_context != null) _context.ExitThread();
                });
            }
            catch { }
            try
            {
                if (_uiThread != null && !_uiThread.Join(2000)) Program.Log("overlay thread did not stop cleanly");
            }
            catch { }
        }

        private void UiThreadMain()
        {
            try
            {
                _context = new ApplicationContext();
                _pill = new StatusPillForm();
                if (_pill.Handle == IntPtr.Zero) throw new InvalidOperationException("Unable to create overlay window handle");
                InstallHook();
                _ready.Set();
                Application.Run(_context);
            }
            catch (Exception ex)
            {
                Program.Log("overlay thread failed: " + ex.Message);
                if (_ready != null) _ready.Set();
            }
            finally
            {
                UninstallHook();
                try { if (_pill != null && !_pill.IsDisposed) _pill.Dispose(); } catch { }
            }
        }

        private void InstallHook()
        {
            try
            {
                IntPtr module = NativeMethods.GetModuleHandleW(null);
                _keyboardHook = NativeMethods.SetWindowsHookExW(NativeMethods.WH_KEYBOARD_LL, _hookProc, module, 0);
                if (_keyboardHook == IntPtr.Zero) Program.Log("unable to install physical Escape keyboard hook");
            }
            catch (Exception ex)
            {
                Program.Log("unable to install physical Escape keyboard hook: " + ex.Message);
            }
        }

        private void UninstallHook()
        {
            if (_keyboardHook != IntPtr.Zero)
            {
                NativeMethods.UnhookWindowsHookEx(_keyboardHook);
                _keyboardHook = IntPtr.Zero;
            }
        }

        private IntPtr KeyboardHookCallback(int nCode, IntPtr wParam, IntPtr lParam)
        {
            if (nCode >= 0 && (wParam.ToInt32() == NativeMethods.WM_KEYDOWN || wParam.ToInt32() == NativeMethods.WM_SYSKEYDOWN))
            {
                NativeMethods.KBDLLHOOKSTRUCT data = (NativeMethods.KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(NativeMethods.KBDLLHOOKSTRUCT));
                bool injected = (data.flags & NativeMethods.LLKHF_INJECTED) != 0;
                bool active;
                lock (_turnSync) active = _activeTurn != null;
                if (!injected && active && data.vkCode == NativeMethods.VK_ESCAPE)
                {
                    try
                    {
                        Program.EmitEvent("interrupt", new Dictionary<string, object> { { "reason", "physical_escape" } });
                    }
                    catch { }
                    try { HideOverlayCore(); } catch { }
                    Program.Log("physical Escape pressed; exiting with code 130");
                    Environment.Exit(130);
                }
            }
            return NativeMethods.CallNextHookEx(_keyboardHook, nCode, wParam, lParam);
        }

        private void ShowOverlay()
        {
            if (!_enabled || _disposed) return;
            try
            {
                RunOnUiThread(delegate
                {
                    if (_pill == null || _pill.IsDisposed) return;
                    _pill.PositionNearTopCenter();
                    if (!_pill.Visible) _pill.Show();
                    _overlayVisible = true;
                });
            }
            catch (Exception ex)
            {
                Program.Log("unable to show overlay: " + ex.Message);
            }
        }

        private void HideOverlay()
        {
            if (!_enabled || _disposed) return;
            try { RunOnUiThread(HideOverlayCore); } catch { }
        }

        private void HideOverlayCore()
        {
            if (_pill != null && !_pill.IsDisposed && _pill.Visible) _pill.Hide();
            _overlayVisible = false;
        }

        private void RunOnUiThread(MethodInvoker action)
        {
            if (_pill == null || _pill.IsDisposed) return;
            if (_pill.InvokeRequired) _pill.Invoke(action);
            else action();
        }

        private sealed class StatusPillForm : Form
        {
            private readonly Label _label;

            internal StatusPillForm()
            {
                FormBorderStyle = FormBorderStyle.None;
                ShowInTaskbar = false;
                StartPosition = FormStartPosition.Manual;
                TopMost = true;
                Width = 310;
                Height = 34;
                BackColor = Color.FromArgb(18, 18, 18);
                Opacity = 0.88;
                _label = new Label();
                _label.Dock = DockStyle.Fill;
                _label.TextAlign = ContentAlignment.MiddleCenter;
                _label.ForeColor = Color.White;
                _label.Font = new Font("Segoe UI", 9.0f, FontStyle.Regular);
                _label.Text = "Open-CUA Active — Esc to stop";
                Controls.Add(_label);
            }

            protected override CreateParams CreateParams
            {
                get
                {
                    const int WS_EX_LAYERED = 0x00080000;
                    const int WS_EX_TRANSPARENT = 0x00000020;
                    const int WS_EX_TOPMOST = 0x00000008;
                    const int WS_EX_TOOLWINDOW = 0x00000080;
                    const int WS_EX_NOACTIVATE = 0x08000000;
                    CreateParams cp = base.CreateParams;
                    cp.ExStyle |= WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE;
                    return cp;
                }
            }

            protected override void OnHandleCreated(EventArgs e)
            {
                base.OnHandleCreated(e);
                try { NativeMethods.SetWindowDisplayAffinity(Handle, NativeMethods.WDA_EXCLUDEFROMCAPTURE); } catch { }
            }

            internal void PositionNearTopCenter()
            {
                Rectangle virtualScreen = SystemInformation.VirtualScreen;
                Left = virtualScreen.Left + (virtualScreen.Width - Width) / 2;
                Top = virtualScreen.Top + 18;
            }

            protected override void Dispose(bool disposing)
            {
                if (disposing && _label != null) _label.Dispose();
                base.Dispose(disposing);
            }
        }
    }
}
