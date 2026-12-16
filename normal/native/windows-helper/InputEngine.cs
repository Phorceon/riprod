using System;
using System.Collections.Generic;
using System.Threading;
using System.Windows.Forms;

namespace OpenCuaHelper
{
    internal sealed class InputEngine
    {
        private readonly WindowDiscovery _windows;
        private readonly CaptureEngine _capture;
        private readonly object _inputSync = new object();
        private bool _leftDown;
        private bool _rightDown;
        private bool _middleDown;
        private string _activeDesktopDragId;

        internal InputEngine(WindowDiscovery windows, CaptureEngine capture)
        {
            _windows = windows;
            _capture = capture;
        }

        internal object Click(Dictionary<string, object> parameters, bool desktop)
        {
            string button = MouseButton(parameters);
            int clickCount = WireUtil.Int32Value(WireUtil.Get(parameters, "click_count", WireUtil.Get(parameters, "clickCount")), 1);
            if (clickCount <= 0) throw new HelperException("click_count must be positive", "INVALID_PARAMS");
            if (button == "right" && clickCount > 1) throw new HelperException("Right double-click is not supported", "INVALID_PARAMS");
            PointTarget point = desktop ? ResolveDesktopPoint(parameters) : ResolveWindowPoint(parameters);
            ClickPhysicalPoint(point.X, point.Y, button, clickCount, point.Hwnd);
            return SimpleResult("clicked");
        }

        internal object Move(Dictionary<string, object> parameters, bool desktop)
        {
            PointTarget point = desktop ? ResolveDesktopPoint(parameters) : ResolveWindowPoint(parameters);
            lock (_inputSync)
            {
                MoveMouse(point.X, point.Y);
            }
            return SimpleResult("moved");
        }

        internal object Drag(Dictionary<string, object> parameters, bool desktop)
        {
            PointTarget start;
            PointTarget end;
            if (desktop)
            {
                object[] path = WireUtil.Get(parameters, "path") as object[];
                if (path != null && path.Length >= 2)
                {
                    start = ResolveDesktopPoint(WireUtil.Object(path[0]) ?? parameters);
                    end = ResolveDesktopPoint(WireUtil.Object(path[path.Length - 1]) ?? parameters);
                }
                else
                {
                    start = ResolveDesktopPoint(parameters, "from_x", "from_y");
                    end = ResolveDesktopPoint(parameters, "to_x", "to_y");
                }
            }
            else
            {
                start = ResolveWindowPoint(parameters, "from_x", "from_y");
                end = ResolveWindowPoint(parameters, "to_x", "to_y");
            }

            lock (_inputSync)
            {
                MoveMouse(start.X, start.Y);
                MouseDown("left");
                Thread.Sleep(60);
                const int steps = 12;
                for (int i = 1; i <= steps; i++)
                {
                    int x = start.X + (int)Math.Round((end.X - start.X) * (i / (double)steps));
                    int y = start.Y + (int)Math.Round((end.Y - start.Y) * (i / (double)steps));
                    MoveMouse(x, y);
                    Thread.Sleep(16);
                }
                MouseUp("left");
            }
            return SimpleResult("dragged");
        }

        internal object Scroll(Dictionary<string, object> parameters, bool desktop)
        {
            PointTarget point = desktop ? ResolveDesktopPoint(parameters) : ResolveWindowPoint(parameters);
            int scrollX = WireUtil.Int32Value(WireUtil.Get(parameters, "scrollX", WireUtil.Get(parameters, "delta_x", WireUtil.Get(parameters, "deltaX"))), 0);
            int scrollY = WireUtil.Int32Value(WireUtil.Get(parameters, "scrollY", WireUtil.Get(parameters, "delta_y", WireUtil.Get(parameters, "deltaY"))), 0);
            if (scrollX == 0 && scrollY == 0) throw new HelperException("scroll requires a nonzero scrollX/scrollY delta", "INVALID_PARAMS");
            lock (_inputSync)
            {
                MoveMouse(point.X, point.Y);
                if (scrollY != 0) SendMouse(NativeMethods.MOUSEEVENTF_WHEEL, 0, 0, scrollY);
                if (scrollX != 0) SendMouse(NativeMethods.MOUSEEVENTF_HWHEEL, 0, 0, scrollX);
            }
            return SimpleResult("scrolled");
        }

        internal object TypeText(Dictionary<string, object> parameters, bool desktop)
        {
            string text = WireUtil.StringValue(WireUtil.Get(parameters, "text"));
            if (text == null) throw new HelperException("type_text requires text", "INVALID_PARAMS");
            IntPtr hwnd = IntPtr.Zero;
            if (!desktop)
            {
                hwnd = _windows.ResolveWindowHandle(parameters);
                EnsureUsableWindow(hwnd);
                _windows.ActivateWindowHandle(hwnd);
            }
            EnsureDesktopUnlocked();
            if (text.Length <= 160 && text.IndexOf('\r') < 0 && text.IndexOf('\n') < 0)
            {
                lock (_inputSync) SendUnicodeText(text);
            }
            else
            {
                SetClipboardText(text);
                lock (_inputSync) SendChord(new string[] { "Control_L" }, "v", false);
            }
            return new Dictionary<string, object> { { "ok", true }, { "action", "typed" }, { "characters", text.Length } };
        }

        internal object Paste(Dictionary<string, object> parameters, bool desktop)
        {
            string text = WireUtil.StringValue(WireUtil.Get(parameters, "text"));
            if (text == null) throw new HelperException("paste requires text", "INVALID_PARAMS");
            string format = WireUtil.StringValue(WireUtil.Get(parameters, "format"), "text").ToLowerInvariant();
            if (format != "text" && format != "html" && format != "md") throw new HelperException("format must be text, md, or html", "INVALID_PARAMS");
            if (!desktop)
            {
                IntPtr hwnd = _windows.ResolveWindowHandle(parameters);
                EnsureUsableWindow(hwnd);
                _windows.ActivateWindowHandle(hwnd);
            }
            EnsureDesktopUnlocked();
            SetClipboardContent(text, format);
            lock (_inputSync) SendChord(new string[] { "Control_L" }, "v", false);
            return new Dictionary<string, object> { { "ok", true }, { "action", "pasted" }, { "format", format }, { "characters", text.Length } };
        }

        internal object PressKey(Dictionary<string, object> parameters, bool desktop)
        {
            string chord = WireUtil.StringValue(WireUtil.Get(parameters, "key", WireUtil.Get(parameters, "chord")));
            if (string.IsNullOrWhiteSpace(chord)) throw new HelperException("press_key requires key", "INVALID_PARAMS");
            if (!desktop)
            {
                IntPtr hwnd = _windows.ResolveWindowHandle(parameters);
                EnsureUsableWindow(hwnd);
                _windows.ActivateWindowHandle(hwnd);
            }
            EnsureDesktopUnlocked();
            ParsedChord parsed = ParseChord(chord);
            lock (_inputSync) SendChord(parsed.Modifiers, parsed.Key, parsed.UppercaseLetter);
            return new Dictionary<string, object> { { "ok", true }, { "action", "key_pressed" }, { "key", chord } };
        }

        internal object HoldKey(Dictionary<string, object> parameters, bool desktop)
        {
            int durationMs = WireUtil.Int32Value(WireUtil.Get(parameters, "duration_ms", WireUtil.Get(parameters, "durationMs")), 500);
            if (durationMs < 10 || durationMs > 10000) throw new HelperException("duration_ms must be between 10 and 10000", "INVALID_PARAMS");

            List<string> rawTokens = new List<string>();
            object keysObj = WireUtil.Get(parameters, "keys");
            System.Collections.IEnumerable keysEnum = keysObj as System.Collections.IEnumerable;
            if (keysEnum != null && !(keysObj is string))
            {
                foreach (object item in keysEnum)
                {
                    string token = WireUtil.StringValue(item);
                    if (!string.IsNullOrWhiteSpace(token)) rawTokens.Add(NormalizeKeyToken(token));
                }
            }
            if (rawTokens.Count == 0)
            {
                string single = WireUtil.StringValue(WireUtil.Get(parameters, "key", WireUtil.Get(parameters, "chord")));
                if (string.IsNullOrWhiteSpace(single)) throw new HelperException("hold_key requires key or keys", "INVALID_PARAMS");
                foreach (string part in single.Split('+'))
                {
                    if (!string.IsNullOrWhiteSpace(part)) rawTokens.Add(NormalizeKeyToken(part));
                }
            }
            if (rawTokens.Count == 0) throw new HelperException("hold_key requires at least one key", "INVALID_PARAMS");

            if (!desktop)
            {
                IntPtr hwnd = _windows.ResolveWindowHandle(parameters);
                EnsureUsableWindow(hwnd);
                _windows.ActivateWindowHandle(hwnd);
            }
            EnsureDesktopUnlocked();

            List<KeyValuePair<ushort, bool>> held = new List<KeyValuePair<ushort, bool>>();
            foreach (string token in rawTokens)
            {
                ushort vk = KeyToVk(token);
                bool extended = IsExtendedKey(token, vk);
                held.Add(new KeyValuePair<ushort, bool>(vk, extended));
            }

            lock (_inputSync)
            {
                try
                {
                    List<NativeMethods.INPUT> downs = new List<NativeMethods.INPUT>();
                    foreach (KeyValuePair<ushort, bool> entry in held)
                        downs.Add(KeyboardInput(entry.Key, 0, entry.Value ? NativeMethods.KEYEVENTF_EXTENDEDKEY : 0));
                    SendInputBatch(downs);
                    Thread.Sleep(durationMs);
                }
                finally
                {
                    List<NativeMethods.INPUT> ups = new List<NativeMethods.INPUT>();
                    for (int i = held.Count - 1; i >= 0; i--)
                        ups.Add(KeyboardInput(held[i].Key, 0, (held[i].Value ? NativeMethods.KEYEVENTF_EXTENDEDKEY : 0) | NativeMethods.KEYEVENTF_KEYUP));
                    try { SendInputBatch(ups); } catch { }
                }
            }
            return new Dictionary<string, object> { { "ok", true }, { "action", "key_held" }, { "keys", rawTokens.ToArray() }, { "duration_ms", durationMs } };
        }

        internal object HoldMouse(Dictionary<string, object> parameters, bool desktop)
        {
            string button = MouseButton(parameters);
            int durationMs = WireUtil.Int32Value(WireUtil.Get(parameters, "duration_ms", WireUtil.Get(parameters, "durationMs")), 500);
            if (durationMs < 10 || durationMs > 10000) throw new HelperException("duration_ms must be between 10 and 10000", "INVALID_PARAMS");
            if (!desktop)
            {
                IntPtr hwnd = _windows.ResolveWindowHandle(parameters);
                EnsureUsableWindow(hwnd);
                _windows.ActivateWindowHandle(hwnd);
            }
            EnsureDesktopUnlocked();
            lock (_inputSync)
            {
                try
                {
                    MouseDown(button);
                    Thread.Sleep(durationMs);
                }
                finally
                {
                    try { MouseUp(button); } catch { }
                }
            }
            return new Dictionary<string, object> { { "ok", true }, { "action", "mouse_held" }, { "mouse_button", button }, { "duration_ms", durationMs } };
        }

        internal object MoveRelative(Dictionary<string, object> parameters, bool desktop)
        {
            int dx = WireUtil.Int32Value(WireUtil.Get(parameters, "dx"), 0);
            int dy = WireUtil.Int32Value(WireUtil.Get(parameters, "dy"), 0);
            int steps = WireUtil.Int32Value(WireUtil.Get(parameters, "steps"), 10);
            if (dx == 0 && dy == 0) throw new HelperException("move_relative requires non-zero dx or dy", "INVALID_PARAMS");
            if (steps < 1) steps = 1;
            if (steps > 60) steps = 60;
            if (!desktop)
            {
                IntPtr hwnd = _windows.ResolveWindowHandle(parameters);
                EnsureUsableWindow(hwnd);
                _windows.ActivateWindowHandle(hwnd);
            }
            EnsureDesktopUnlocked();
            lock (_inputSync)
            {
                int sentX = 0;
                int sentY = 0;
                for (int i = 1; i <= steps; i++)
                {
                    int targetX = (int)Math.Round(dx * (i / (double)steps));
                    int targetY = (int)Math.Round(dy * (i / (double)steps));
                    int stepX = targetX - sentX;
                    int stepY = targetY - sentY;
                    sentX = targetX;
                    sentY = targetY;
                    if (stepX != 0 || stepY != 0)
                    {
                        SendMouse(NativeMethods.MOUSEEVENTF_MOVE, stepX, stepY, 0);
                    }
                    if (steps > 1) Thread.Sleep(12);
                }
            }
            return new Dictionary<string, object> { { "ok", true }, { "action", "moved_relative" }, { "dx", dx }, { "dy", dy }, { "steps", steps } };
        }

        internal object DesktopMouseButton(Dictionary<string, object> parameters, bool down)
        {
            string button = MouseButton(parameters);
            PointTarget point = ResolveDesktopPoint(parameters, null, null, true);
            EnsureDesktopUnlocked();
            lock (_inputSync)
            {
                if (point.Valid) MoveMouse(point.X, point.Y);
                if (down) MouseDown(button); else MouseUp(button);
            }
            return SimpleResult(down ? "mouse_down" : "mouse_up");
        }

        internal object DesktopDragStart(Dictionary<string, object> parameters)
        {
            string dragId = WireUtil.StringValue(WireUtil.Get(parameters, "drag_id", WireUtil.Get(parameters, "dragId")));
            if (string.IsNullOrEmpty(dragId)) throw new HelperException("desktop_drag_start requires drag_id", "INVALID_PARAMS");
            if (_activeDesktopDragId != null) throw new HelperException("Another desktop drag is already active", "INPUT_BUSY", true);
            PointTarget point = ResolveDesktopPoint(parameters);
            EnsureDesktopUnlocked();
            lock (_inputSync)
            {
                MoveMouse(point.X, point.Y);
                MouseDown("left");
                _activeDesktopDragId = dragId;
            }
            return new Dictionary<string, object> { { "ok", true }, { "action", "drag_started" }, { "drag_id", dragId } };
        }

        internal object DesktopDragMove(Dictionary<string, object> parameters)
        {
            string dragId = RequireActiveDrag(parameters);
            PointTarget point = ResolveDesktopPoint(parameters);
            lock (_inputSync) MoveMouse(point.X, point.Y);
            return new Dictionary<string, object> { { "ok", true }, { "action", "drag_moved" }, { "drag_id", dragId } };
        }

        internal object DesktopDragEnd(Dictionary<string, object> parameters)
        {
            string dragId = RequireActiveDrag(parameters);
            PointTarget point = ResolveDesktopPoint(parameters, "x", "y", true);
            lock (_inputSync)
            {
                if (point.Valid) MoveMouse(point.X, point.Y);
                MouseUp("left");
                _activeDesktopDragId = null;
            }
            return new Dictionary<string, object> { { "ok", true }, { "action", "drag_ended" }, { "drag_id", dragId } };
        }

        private string RequireActiveDrag(Dictionary<string, object> parameters)
        {
            string dragId = WireUtil.StringValue(WireUtil.Get(parameters, "drag_id", WireUtil.Get(parameters, "dragId")));
            if (string.IsNullOrEmpty(dragId) || _activeDesktopDragId == null || dragId != _activeDesktopDragId)
                throw new HelperException("drag_id does not match the active desktop drag", "STALE_REFERENCE", true);
            return dragId;
        }

        internal object CancelDesktop()
        {
            ReleaseHeldMouseButtons();
            lock (_inputSync) _activeDesktopDragId = null;
            return new Dictionary<string, object> { { "ok", true }, { "cancelled", true } };
        }

        internal object CloseDesktop()
        {
            ReleaseHeldMouseButtons();
            return new Dictionary<string, object> { { "ok", true }, { "closed", true } };
        }

        internal void ReleaseHeldMouseButtons()
        {
            lock (_inputSync)
            {
                try { if (_leftDown) MouseUp("left"); } catch { }
                try { if (_rightDown) MouseUp("right"); } catch { }
                try { if (_middleDown) MouseUp("middle"); } catch { }
                _leftDown = _rightDown = _middleDown = false;
                _activeDesktopDragId = null;
            }
        }

        internal void ClickPhysicalPoint(int physicalX, int physicalY, string button, int clickCount, IntPtr targetHwnd)
        {
            EnsureDesktopUnlocked();
            lock (_inputSync)
            {
                MoveMouse(physicalX, physicalY);
                for (int i = 0; i < clickCount; i++)
                {
                    MouseDown(button);
                    Thread.Sleep(35);
                    MouseUp(button);
                    if (i + 1 < clickCount) Thread.Sleep(70);
                }
            }
        }

        private PointTarget ResolveWindowPoint(Dictionary<string, object> parameters)
        {
            return ResolveWindowPoint(parameters, "x", "y");
        }

        private PointTarget ResolveWindowPoint(Dictionary<string, object> parameters, string xName, string yName)
        {
            IntPtr hwnd = _windows.ResolveWindowHandle(parameters);
            EnsureUsableWindow(hwnd);
            EnsureDesktopUnlocked();
            _windows.ActivateWindowHandle(hwnd);
            CachedScreenshot cached = ValidateWindowScreenshot(hwnd, WireUtil.StringValue(WireUtil.Get(parameters, "screenshotId", WireUtil.Get(parameters, "screenshot_id"))));
            double x = WireUtil.DoubleValue(WireUtil.Get(parameters, xName), double.NaN);
            double y = WireUtil.DoubleValue(WireUtil.Get(parameters, yName), double.NaN);
            if (double.IsNaN(x) || double.IsNaN(y)) throw new HelperException("Coordinate input requires numeric x/y", "INVALID_PARAMS");
            if (x < 0 || y < 0 || x > cached.LogicalWidth || y > cached.LogicalHeight)
                throw new HelperException("Coordinates are outside the referenced screenshot region", "INVALID_COORDINATES");

            int physicalX;
            int physicalY;
            DpiAndCoords.LogicalPointToPhysical(x, y, cached.PhysicalBounds.Left, cached.PhysicalBounds.Top, cached.ScaleFactor, out physicalX, out physicalY);
            ValidateHitTarget(hwnd, physicalX, physicalY);
            return new PointTarget(physicalX, physicalY, hwnd);
        }

        private CachedScreenshot ValidateWindowScreenshot(IntPtr hwnd, string screenshotId)
        {
            CachedScreenshot latest = _capture.LatestForWindow(hwnd);
            if (latest == null) throw new HelperException("No fresh screenshot exists for this window; call get_window_state first", "STALE_REFERENCE", true);
            CachedScreenshot cached = latest;
            if (!string.IsNullOrEmpty(screenshotId))
            {
                cached = _capture.GetScreenshot(screenshotId);
                if (cached == null || cached.Desktop || cached.Hwnd != hwnd)
                    throw new HelperException("screenshotId is unknown or belongs to a different target", "STALE_REFERENCE", true);
                if (!string.Equals(cached.Id, latest.Id, StringComparison.Ordinal))
                    throw new HelperException("screenshotId is stale; capture fresh window state first", "STALE_REFERENCE", true);
            }

            NativeMethods.RECT physical;
            NativeMethods.RECT logical;
            double scale;
            if (!_windows.TryGetWindowGeometry(hwnd, out physical, out logical, out scale))
                throw new HelperException("Target window is minimized, hidden, or gone", "WINDOW_NOT_CAPTURABLE", true);
            if (physical.Left != cached.PhysicalBounds.Left || physical.Top != cached.PhysicalBounds.Top || physical.Right != cached.PhysicalBounds.Right || physical.Bottom != cached.PhysicalBounds.Bottom)
                throw new HelperException("Target window moved or resized since the screenshot; capture fresh state first", "STALE_REFERENCE", true);
            return cached;
        }

        private PointTarget ResolveDesktopPoint(Dictionary<string, object> parameters)
        {
            return ResolveDesktopPoint(parameters, "x", "y");
        }

        private PointTarget ResolveDesktopPoint(Dictionary<string, object> parameters, string xName, string yName)
        {
            return ResolveDesktopPoint(parameters, xName, yName, false);
        }

        private PointTarget ResolveDesktopPoint(Dictionary<string, object> parameters, string xName, string yName, bool optional)
        {
            CachedScreenshot cached = _capture.LatestDesktop();
            if (cached == null) throw new HelperException("No fresh desktop screenshot exists; call desktop_get_screenshot first", "STALE_REFERENCE", true);
            object xObj = xName == null ? null : WireUtil.Get(parameters, xName);
            object yObj = yName == null ? null : WireUtil.Get(parameters, yName);
            if (xObj == null || yObj == null)
            {
                if (optional) return PointTarget.Invalid;
                throw new HelperException("Coordinate input requires numeric x/y", "INVALID_PARAMS");
            }
            double x = WireUtil.DoubleValue(xObj, double.NaN);
            double y = WireUtil.DoubleValue(yObj, double.NaN);
            if (double.IsNaN(x) || double.IsNaN(y) || x < 0 || y < 0 || x > cached.LogicalWidth || y > cached.LogicalHeight)
                throw new HelperException("Coordinates are outside the latest desktop screenshot", "INVALID_COORDINATES");
            int physicalX = cached.PhysicalBounds.Left + (int)Math.Round(x * cached.ScaleFactor, MidpointRounding.AwayFromZero);
            int physicalY = cached.PhysicalBounds.Top + (int)Math.Round(y * cached.ScaleFactor, MidpointRounding.AwayFromZero);
            return new PointTarget(physicalX, physicalY, IntPtr.Zero);
        }

        private void EnsureUsableWindow(IntPtr hwnd)
        {
            if (!NativeMethods.IsWindow(hwnd)) throw new HelperException("Target window is gone", "WINDOW_GONE", true);
            if (!NativeMethods.IsWindowVisible(hwnd)) throw new HelperException("Target window is not visible", "WINDOW_NOT_CAPTURABLE", true);
        }

        internal static bool DesktopLocked()
        {
            IntPtr desktop = NativeMethods.OpenInputDesktop(0, false, 0x0100);
            if (desktop == IntPtr.Zero) return true;
            try
            {
                uint needed;
                System.Text.StringBuilder name = new System.Text.StringBuilder(256);
                if (!NativeMethods.GetUserObjectInformationW(desktop, 2, name, name.Capacity * 2, out needed)) return true;
                return !string.Equals(name.ToString(), "Default", StringComparison.OrdinalIgnoreCase);
            }
            finally
            {
                NativeMethods.CloseDesktop(desktop);
            }
        }

        private static void EnsureDesktopUnlocked()
        {
            if (DesktopLocked()) throw new HelperException("Input is refused while the desktop is locked or secure", "DESKTOP_LOCKED", true);
        }

        internal static void ValidateHitTarget(IntPtr expected, int physicalX, int physicalY)
        {
            NativeMethods.POINT point;
            point.X = physicalX;
            point.Y = physicalY;
            IntPtr hit = NativeMethods.WindowFromPoint(point);
            if (hit == IntPtr.Zero) throw new HelperException("No window exists at the target point", "HIT_TEST_FAILED", true);
            IntPtr hitRoot = NativeMethods.GetAncestor(hit, NativeMethods.GA_ROOT);
            IntPtr expectedRoot = NativeMethods.GetAncestor(expected, NativeMethods.GA_ROOT);
            if (hitRoot == expectedRoot) return;

            uint hitPid;
            uint expectedPid;
            NativeMethods.GetWindowThreadProcessId(hitRoot, out hitPid);
            NativeMethods.GetWindowThreadProcessId(expectedRoot, out expectedPid);
            if (hitPid != 0 && hitPid == expectedPid) return;
            string hitProcess = "another process";
            try { hitProcess = System.Diagnostics.Process.GetProcessById((int)hitPid).ProcessName; } catch { }
            throw new HelperException("Target point is occluded by " + hitProcess + "; activate the window or capture fresh state", "TARGET_OCCLUDED", true);
        }

        private static string MouseButton(Dictionary<string, object> parameters)
        {
            string button = WireUtil.StringValue(WireUtil.Get(parameters, "mouse_button", WireUtil.Get(parameters, "mouseButton")), "left").ToLowerInvariant();
            if (button != "left" && button != "right" && button != "middle") throw new HelperException("mouse_button must be left, right, or middle", "INVALID_PARAMS");
            return button;
        }

        private static void MoveMouse(int physicalX, int physicalY)
        {
            int nx;
            int ny;
            DpiAndCoords.PhysicalToNormalizedVirtual(physicalX, physicalY, out nx, out ny);
            SendMouse(NativeMethods.MOUSEEVENTF_MOVE | NativeMethods.MOUSEEVENTF_ABSOLUTE | NativeMethods.MOUSEEVENTF_VIRTUALDESK, nx, ny, 0);
        }

        private void MouseDown(string button)
        {
            uint flag = button == "right" ? NativeMethods.MOUSEEVENTF_RIGHTDOWN : button == "middle" ? NativeMethods.MOUSEEVENTF_MIDDLEDOWN : NativeMethods.MOUSEEVENTF_LEFTDOWN;
            SendMouse(flag, 0, 0, 0);
            if (button == "right") _rightDown = true; else if (button == "middle") _middleDown = true; else _leftDown = true;
        }

        private void MouseUp(string button)
        {
            uint flag = button == "right" ? NativeMethods.MOUSEEVENTF_RIGHTUP : button == "middle" ? NativeMethods.MOUSEEVENTF_MIDDLEUP : NativeMethods.MOUSEEVENTF_LEFTUP;
            SendMouse(flag, 0, 0, 0);
            if (button == "right") _rightDown = false; else if (button == "middle") _middleDown = false; else _leftDown = false;
        }

        private static void SendMouse(uint flags, int x, int y, int wheelDelta)
        {
            NativeMethods.INPUT input = new NativeMethods.INPUT();
            input.type = NativeMethods.INPUT_MOUSE;
            input.mi.dx = x;
            input.mi.dy = y;
            input.mi.dwFlags = flags;
            input.mi.mouseData = unchecked((uint)wheelDelta);
            NativeMethods.INPUT[] inputs = new NativeMethods.INPUT[] { input };
            uint sent = NativeMethods.SendInput(1, inputs, System.Runtime.InteropServices.Marshal.SizeOf(typeof(NativeMethods.INPUT)));
            if (sent != 1) throw new HelperException("SendInput mouse event was blocked", "INPUT_BLOCKED", true);
        }

        private static void SendUnicodeText(string text)
        {
            List<NativeMethods.INPUT> inputs = new List<NativeMethods.INPUT>();
            foreach (char c in text)
            {
                inputs.Add(KeyboardInput(0, c, NativeMethods.KEYEVENTF_UNICODE));
                inputs.Add(KeyboardInput(0, c, NativeMethods.KEYEVENTF_UNICODE | NativeMethods.KEYEVENTF_KEYUP));
            }
            SendInputBatch(inputs);
        }

        private static void SendChord(string[] modifiers, string key, bool addShift)
        {
            List<ushort> modifierKeys = new List<ushort>();
            foreach (string modifier in modifiers)
            {
                ushort vk = KeyToVk(modifier);
                if (!modifierKeys.Contains(vk)) modifierKeys.Add(vk);
            }
            ushort keyVk = KeyToVk(key);
            bool extended = IsExtendedKey(key, keyVk);
            if (addShift && !modifierKeys.Contains((ushort)NativeMethods.VK_SHIFT)) modifierKeys.Insert(0, (ushort)NativeMethods.VK_SHIFT);

            List<NativeMethods.INPUT> inputs = new List<NativeMethods.INPUT>();
            foreach (ushort vk in modifierKeys) inputs.Add(KeyboardInput(vk, 0, 0));
            inputs.Add(KeyboardInput(keyVk, 0, extended ? NativeMethods.KEYEVENTF_EXTENDEDKEY : 0));
            inputs.Add(KeyboardInput(keyVk, 0, (extended ? NativeMethods.KEYEVENTF_EXTENDEDKEY : 0) | NativeMethods.KEYEVENTF_KEYUP));
            for (int i = modifierKeys.Count - 1; i >= 0; i--) inputs.Add(KeyboardInput(modifierKeys[i], 0, NativeMethods.KEYEVENTF_KEYUP));
            SendInputBatch(inputs);
        }

        private static NativeMethods.INPUT KeyboardInput(ushort vk, ushort unicode, uint flags)
        {
            NativeMethods.INPUT input = new NativeMethods.INPUT();
            input.type = NativeMethods.INPUT_KEYBOARD;
            input.ki.wVk = vk;
            if ((flags & NativeMethods.KEYEVENTF_UNICODE) != 0)
            {
                input.ki.wScan = unicode;
            }
            else if (vk != 0)
            {
                input.ki.wScan = (ushort)(NativeMethods.MapVirtualKeyW(vk, 0) & 0xFF);
            }
            input.ki.dwFlags = flags;
            return input;
        }

        private static void SendInputBatch(List<NativeMethods.INPUT> inputs)
        {
            if (inputs.Count == 0) return;
            NativeMethods.INPUT[] array = inputs.ToArray();
            uint sent = NativeMethods.SendInput((uint)array.Length, array, System.Runtime.InteropServices.Marshal.SizeOf(typeof(NativeMethods.INPUT)));
            if (sent != array.Length) throw new HelperException("SendInput keyboard input was blocked", "INPUT_BLOCKED", true);
        }

        private static void SetClipboardText(string text)
        {
            Clipboard.SetText(text, TextDataFormat.UnicodeText);
        }

        private static void SetClipboardContent(string text, string format)
        {
            if (format == "html" || format == "md")
            {
                string html = format == "md" ? MarkdownToBasicHtml(text) : text;
                DataObject data = new DataObject();
                data.SetData(DataFormats.UnicodeText, text);
                data.SetData(DataFormats.Html, BuildCfHtml(html));
                Clipboard.SetDataObject(data, true);
            }
            else
            {
                Clipboard.SetText(text, TextDataFormat.UnicodeText);
            }
        }

        private static string MarkdownToBasicHtml(string md)
        {
            string escaped = md.Replace("&", "&amp;").Replace("<", "&lt;").Replace(">", "&gt;");
            escaped = System.Text.RegularExpressions.Regex.Replace(escaped, "\\*\\*(.+?)\\*\\*", "<strong>$1</strong>");
            escaped = System.Text.RegularExpressions.Regex.Replace(escaped, "\\*(.+?)\\*", "<em>$1</em>");
            escaped = System.Text.RegularExpressions.Regex.Replace(escaped, "`([^`]+)`", "<code>$1</code>");
            string[] lines = escaped.Replace("\r\n", "\n").Split('\n');
            System.Text.StringBuilder sb = new System.Text.StringBuilder();
            foreach (string rawLine in lines)
            {
                if (rawLine.StartsWith("### ")) sb.Append("<h3>").Append(rawLine.Substring(4)).Append("</h3>");
                else if (rawLine.StartsWith("## ")) sb.Append("<h2>").Append(rawLine.Substring(3)).Append("</h2>");
                else if (rawLine.StartsWith("# ")) sb.Append("<h1>").Append(rawLine.Substring(2)).Append("</h1>");
                else if (rawLine.Length == 0) sb.Append("<br/>");
                else sb.Append("<p>").Append(rawLine).Append("</p>");
            }
            return sb.ToString();
        }

        private static string BuildCfHtml(string html)
        {
            const string header = "Version:0.9\r\nStartHTML:{0:00000000}\r\nEndHTML:{1:00000000}\r\nStartFragment:{2:00000000}\r\nEndFragment:{3:00000000}\r\n";
            string pre = "<html><body>\r\n<!--StartFragment-->";
            string post = "<!--EndFragment-->\r\n</body></html>";
            int headerLength = string.Format(header, 0, 0, 0, 0).Length;
            int startHtml = headerLength;
            int startFragment = startHtml + System.Text.Encoding.UTF8.GetByteCount(pre);
            int endFragment = startFragment + System.Text.Encoding.UTF8.GetByteCount(html);
            int endHtml = endFragment + System.Text.Encoding.UTF8.GetByteCount(post);
            return string.Format(header, startHtml, endHtml, startFragment, endFragment) + pre + html + post;
        }

        private sealed class PointTarget
        {
            public static readonly PointTarget Invalid = new PointTarget(0, 0, IntPtr.Zero, false);
            public int X;
            public int Y;
            public IntPtr Hwnd;
            public bool Valid;
            public PointTarget(int x, int y, IntPtr hwnd) : this(x, y, hwnd, true) { }
            public PointTarget(int x, int y, IntPtr hwnd, bool valid) { X = x; Y = y; Hwnd = hwnd; Valid = valid; }
        }

        private sealed class ParsedChord
        {
            public string[] Modifiers;
            public string Key;
            public bool UppercaseLetter;
        }

        private static ParsedChord ParseChord(string chord)
        {
            string raw = chord.Trim();
            if (raw.Length == 0) throw new HelperException("Key chord must be non-empty", "INVALID_PARAMS");
            List<string> parts = new List<string>();
            if (raw == "+")
            {
                parts.Add("plus");
            }
            else
            {
                string buffer = "";
                for (int i = 0; i < raw.Length; i++)
                {
                    char c = raw[i];
                    if (c == '+')
                    {
                        if (buffer.Length == 0 && i == raw.Length - 1) parts.Add("plus");
                        else if (buffer.Length > 0) { parts.Add(NormalizeKeyToken(buffer)); buffer = ""; }
                    }
                    else buffer += c;
                }
                if (buffer.Length > 0) parts.Add(NormalizeKeyToken(buffer));
            }
            if (parts.Count == 0) throw new HelperException("Invalid key chord: " + chord, "INVALID_PARAMS");
            string key = parts[parts.Count - 1];
            List<string> modifiers = new List<string>();
            for (int i = 0; i < parts.Count - 1; i++)
            {
                if (!IsModifier(parts[i])) throw new HelperException("Non-modifier key cannot appear as modifier: " + parts[i], "INVALID_PARAMS");
                if (!modifiers.Contains(parts[i])) modifiers.Add(parts[i]);
            }
            return new ParsedChord { Modifiers = modifiers.ToArray(), Key = key, UppercaseLetter = KeyRequiresShift(key) };
        }

        private static bool KeyRequiresShift(string key)
        {
            if (key == "plus") return true;
            return key.Length == 1 && (char.IsUpper(key[0]) || "~!@#$%^&*()_+{}|:\"<>?".IndexOf(key[0]) >= 0);
        }

        private static string NormalizeKeyToken(string token)
        {
            string trimmed = token.Trim();
            if (trimmed.Length == 0) throw new HelperException("Empty key token in chord", "INVALID_PARAMS");
            string lower = trimmed.ToLowerInvariant();
            Dictionary<string, string> aliases = KeyAliases();
            if (aliases.ContainsKey(lower)) return aliases[lower];
            if (System.Text.RegularExpressions.Regex.IsMatch(trimmed, "^[Ff]([1-9]|1[0-9]|2[0-4])$")) return "F" + trimmed.Substring(1);
            if (System.Text.RegularExpressions.Regex.IsMatch(trimmed, "^[Kk][Pp]_([0-9]|enter|add|subtract|multiply|divide|decimal)$", System.Text.RegularExpressions.RegexOptions.IgnoreCase))
            {
                string suffix = trimmed.Substring(3).ToLowerInvariant();
                return "KP_" + char.ToUpperInvariant(suffix[0]) + suffix.Substring(1);
            }
            if (trimmed.Length == 1) return trimmed;
            throw new HelperException("Unsupported key token: " + trimmed, "INVALID_PARAMS");
        }

        private static bool IsModifier(string key)
        {
            return key == "Control_L" || key == "Control_R" || key == "Alt_L" || key == "Alt_R" || key == "Shift_L" || key == "Shift_R" || key == "Super_L" || key == "Super_R";
        }

        private static bool IsExtendedKey(string key, ushort vk)
        {
            if (key == "KP_Enter") return true;
            return vk == NativeMethods.VK_INSERT || vk == NativeMethods.VK_DELETE || vk == NativeMethods.VK_HOME || vk == NativeMethods.VK_END || vk == NativeMethods.VK_PRIOR || vk == NativeMethods.VK_NEXT || vk == NativeMethods.VK_UP || vk == NativeMethods.VK_DOWN || vk == NativeMethods.VK_LEFT || vk == NativeMethods.VK_RIGHT || vk == NativeMethods.VK_DIVIDE || vk == NativeMethods.VK_RMENU || vk == NativeMethods.VK_RCONTROL || vk == NativeMethods.VK_LWIN || vk == NativeMethods.VK_RWIN || vk == NativeMethods.VK_APPS;
        }

        private static ushort KeyToVk(string key)
        {
            switch (key)
            {
                case "Control_L": return (ushort)NativeMethods.VK_LCONTROL;
                case "Control_R": return (ushort)NativeMethods.VK_RCONTROL;
                case "Alt_L": return (ushort)NativeMethods.VK_LMENU;
                case "Alt_R": return (ushort)NativeMethods.VK_RMENU;
                case "Shift_L": return (ushort)NativeMethods.VK_LSHIFT;
                case "Shift_R": return (ushort)NativeMethods.VK_RSHIFT;
                case "Super_L": return (ushort)NativeMethods.VK_LWIN;
                case "Super_R": return (ushort)NativeMethods.VK_RWIN;
                case "Return": return (ushort)NativeMethods.VK_RETURN;
                case "Escape": return (ushort)NativeMethods.VK_ESCAPE;
                case "Tab": return (ushort)NativeMethods.VK_TAB;
                case "space": return (ushort)NativeMethods.VK_SPACE;
                case "BackSpace": return (ushort)NativeMethods.VK_BACK;
                case "Delete": return (ushort)NativeMethods.VK_DELETE;
                case "Insert": return (ushort)NativeMethods.VK_INSERT;
                case "Home": return (ushort)NativeMethods.VK_HOME;
                case "End": return (ushort)NativeMethods.VK_END;
                case "Page_Up": return (ushort)NativeMethods.VK_PRIOR;
                case "Page_Down": return (ushort)NativeMethods.VK_NEXT;
                case "Up": return (ushort)NativeMethods.VK_UP;
                case "Down": return (ushort)NativeMethods.VK_DOWN;
                case "Left": return (ushort)NativeMethods.VK_LEFT;
                case "Right": return (ushort)NativeMethods.VK_RIGHT;
                case "Caps_Lock": return (ushort)NativeMethods.VK_CAPITAL;
                case "Num_Lock": return (ushort)NativeMethods.VK_NUMLOCK;
                case "Scroll_Lock": return (ushort)NativeMethods.VK_SCROLL;
                case "Print": return (ushort)NativeMethods.VK_SNAPSHOT;
                case "Pause": return (ushort)NativeMethods.VK_PAUSE;
                case "Menu": return (ushort)NativeMethods.VK_APPS;
                case "plus": return (ushort)NativeMethods.VK_OEM_PLUS;
                case "minus": return (ushort)NativeMethods.VK_OEM_MINUS;
                case "period": return (ushort)NativeMethods.VK_OEM_PERIOD;
                case "comma": return (ushort)NativeMethods.VK_OEM_COMMA;
                case "slash": return (ushort)NativeMethods.VK_OEM_2;
                case "backslash": return (ushort)NativeMethods.VK_OEM_5;
                case "semicolon": return (ushort)NativeMethods.VK_OEM_1;
                case "apostrophe": return (ushort)NativeMethods.VK_OEM_7;
                case "grave": return (ushort)NativeMethods.VK_OEM_3;
                case "bracketleft": return (ushort)NativeMethods.VK_OEM_4;
                case "bracketright": return (ushort)NativeMethods.VK_OEM_6;
                case "equal": return (ushort)NativeMethods.VK_OEM_PLUS;
                case "KP_Enter": return (ushort)NativeMethods.VK_RETURN;
                case "KP_Add": return (ushort)NativeMethods.VK_ADD;
                case "KP_Subtract": return (ushort)NativeMethods.VK_SUBTRACT;
                case "KP_Multiply": return (ushort)NativeMethods.VK_MULTIPLY;
                case "KP_Divide": return (ushort)NativeMethods.VK_DIVIDE;
                case "KP_Decimal": return (ushort)NativeMethods.VK_DECIMAL;
            }
            if (key.Length >= 2 && key.Length <= 3 && key[0] == 'F')
            {
                int number;
                if (int.TryParse(key.Substring(1), out number) && number >= 1 && number <= 24) return (ushort)(0x6F + number);
            }
            if (key.StartsWith("KP_") && key.Length == 4 && char.IsDigit(key[3])) return (ushort)(NativeMethods.VK_NUMPAD0 + (key[3] - '0'));
            if (key.Length == 1)
            {
                char c = char.ToUpperInvariant(key[0]);
                if (c >= 'A' && c <= 'Z') return (ushort)c;
                if (c >= '0' && c <= '9') return (ushort)c;
                switch (key[0])
                {
                    case ' ': return (ushort)NativeMethods.VK_SPACE;
                    case '!': return (ushort)'1';
                    case '@': return (ushort)'2';
                    case '#': return (ushort)'3';
                    case '$': return (ushort)'4';
                    case '%': return (ushort)'5';
                    case '^': return (ushort)'6';
                    case '&': return (ushort)'7';
                    case '*': return (ushort)'8';
                    case '(': return (ushort)'9';
                    case ')': return (ushort)'0';
                    case '+': case '=': return (ushort)NativeMethods.VK_OEM_PLUS;
                    case '-': case '_': return (ushort)NativeMethods.VK_OEM_MINUS;
                    case '.': case '>': return (ushort)NativeMethods.VK_OEM_PERIOD;
                    case ',': case '<': return (ushort)NativeMethods.VK_OEM_COMMA;
                    case '/': case '?': return (ushort)NativeMethods.VK_OEM_2;
                    case '\\': case '|': return (ushort)NativeMethods.VK_OEM_5;
                    case ';': case ':': return (ushort)NativeMethods.VK_OEM_1;
                    case '\'': case '"': return (ushort)NativeMethods.VK_OEM_7;
                    case '`': case '~': return (ushort)NativeMethods.VK_OEM_3;
                    case '[': case '{': return (ushort)NativeMethods.VK_OEM_4;
                    case ']': case '}': return (ushort)NativeMethods.VK_OEM_6;
                }
            }
            throw new HelperException("Unsupported key token: " + key, "INVALID_PARAMS");
        }

        private static Dictionary<string, string> KeyAliases()
        {
            Dictionary<string, string> aliases = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            aliases["ctrl"] = "Control_L"; aliases["control"] = "Control_L"; aliases["control_l"] = "Control_L"; aliases["lctrl"] = "Control_L"; aliases["control_r"] = "Control_R"; aliases["rctrl"] = "Control_R";
            aliases["alt"] = "Alt_L"; aliases["alt_l"] = "Alt_L"; aliases["lalt"] = "Alt_L"; aliases["option"] = "Alt_L"; aliases["alt_r"] = "Alt_R"; aliases["ralt"] = "Alt_R";
            aliases["shift"] = "Shift_L"; aliases["shift_l"] = "Shift_L"; aliases["lshift"] = "Shift_L"; aliases["shift_r"] = "Shift_R"; aliases["rshift"] = "Shift_R";
            aliases["win"] = "Super_L"; aliases["windows"] = "Super_L"; aliases["meta"] = "Super_L"; aliases["cmd"] = "Super_L"; aliases["command"] = "Super_L"; aliases["super"] = "Super_L"; aliases["super_l"] = "Super_L"; aliases["super_r"] = "Super_R";
            aliases["enter"] = "Return"; aliases["return"] = "Return"; aliases["esc"] = "Escape"; aliases["escape"] = "Escape"; aliases["tab"] = "Tab"; aliases["space"] = "space"; aliases[" "] = "space";
            aliases["backspace"] = "BackSpace"; aliases["bs"] = "BackSpace"; aliases["del"] = "Delete"; aliases["delete"] = "Delete"; aliases["ins"] = "Insert"; aliases["insert"] = "Insert";
            aliases["home"] = "Home"; aliases["end"] = "End"; aliases["pageup"] = "Page_Up"; aliases["page_up"] = "Page_Up"; aliases["pgup"] = "Page_Up"; aliases["pagedown"] = "Page_Down"; aliases["page_down"] = "Page_Down"; aliases["pgdn"] = "Page_Down";
            aliases["up"] = "Up"; aliases["arrowup"] = "Up"; aliases["down"] = "Down"; aliases["arrowdown"] = "Down"; aliases["left"] = "Left"; aliases["arrowleft"] = "Left"; aliases["right"] = "Right"; aliases["arrowright"] = "Right";
            aliases["capslock"] = "Caps_Lock"; aliases["caps_lock"] = "Caps_Lock"; aliases["numlock"] = "Num_Lock"; aliases["num_lock"] = "Num_Lock"; aliases["scrolllock"] = "Scroll_Lock"; aliases["scroll_lock"] = "Scroll_Lock";
            aliases["printscreen"] = "Print"; aliases["print"] = "Print"; aliases["pause"] = "Pause"; aliases["menu"] = "Menu"; aliases["apps"] = "Menu";
            aliases["plus"] = "plus"; aliases["minus"] = "minus"; aliases["period"] = "period"; aliases["comma"] = "comma"; aliases["slash"] = "slash"; aliases["backslash"] = "backslash"; aliases["semicolon"] = "semicolon"; aliases["apostrophe"] = "apostrophe"; aliases["grave"] = "grave"; aliases["bracketleft"] = "bracketleft"; aliases["bracketright"] = "bracketright"; aliases["equal"] = "equal";
            return aliases;
        }

        private static Dictionary<string, object> SimpleResult(string action)
        {
            return new Dictionary<string, object> { { "ok", true }, { "action", action } };
        }
    }
}
