using Microsoft.Win32;
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;

namespace OpenCuaHelper
{
    internal sealed class WindowDiscovery
    {
        private static readonly NativeMethods.EnumWindowsProc EnumCallback = EnumWindowCallback;
        private static List<IntPtr> _enumResults;

        private sealed class ProcessIdentity
        {
            public uint ProcessId;
            public string ProcessName;
            public string ExecutablePath;
        }

        internal List<Dictionary<string, object>> ListWindows()
        {
            List<Dictionary<string, object>> windows = new List<Dictionary<string, object>>();
            foreach (IntPtr hwnd in EnumerateTopLevelWindows())
            {
                Dictionary<string, object> item = DescribeWindow(hwnd, false);
                if (item != null) windows.Add(item);
            }
            return windows;
        }

        internal Dictionary<string, object> GetWindow(Dictionary<string, object> parameters)
        {
            long id = WireUtil.WindowId(parameters);
            Dictionary<string, object> window = GetWindowByHandle(new IntPtr(id), true);
            string expectedApp = WireUtil.StringValue(WireUtil.Get(parameters, "app"));
            if (!string.IsNullOrEmpty(expectedApp))
            {
                string actualApp = WireUtil.StringValue(window["app"], "");
                string processName = WireUtil.StringValue(WireUtil.Get(window, "processName"), "");
                if (!string.Equals(actualApp, expectedApp, StringComparison.OrdinalIgnoreCase) && !string.Equals(processName, expectedApp, StringComparison.OrdinalIgnoreCase))
                    throw new HelperException("Window id does not belong to app " + expectedApp, "WINDOW_APP_MISMATCH", true);
            }
            return window;
        }

        internal Dictionary<string, object> GetWindowByHandle(IntPtr hwnd, bool required)
        {
            Dictionary<string, object> window = DescribeWindow(hwnd, true);
            if (window == null && required) throw new HelperException("Window is no longer available or targetable", "WINDOW_GONE", true);
            return window;
        }

        internal bool TryGetWindowGeometry(IntPtr hwnd, out NativeMethods.RECT physical, out NativeMethods.RECT logical, out double scale)
        {
            physical = new NativeMethods.RECT();
            logical = new NativeMethods.RECT();
            scale = DpiAndCoords.GetScaleFactorForWindow(hwnd);
            if (!NativeMethods.IsWindow(hwnd) || !NativeMethods.IsWindowVisible(hwnd) || NativeMethods.IsIconic(hwnd)) return false;
            try
            {
                physical = DpiAndCoords.GetWindowPhysicalRect(hwnd);
                logical = DpiAndCoords.PhysicalToLogical(physical, scale);
                return physical.Width > 0 && physical.Height > 0;
            }
            catch
            {
                return false;
            }
        }

        internal List<Dictionary<string, object>> ListApps()
        {
            List<Dictionary<string, object>> windows = ListWindows();
            Dictionary<string, Dictionary<string, object>> apps = new Dictionary<string, Dictionary<string, object>>(StringComparer.OrdinalIgnoreCase);

            foreach (Dictionary<string, object> window in windows)
            {
                string appId = WireUtil.StringValue(window["app"], "unknown");
                string processName = WireUtil.StringValue(WireUtil.Get(window, "processName"), appId);
                Dictionary<string, object> app;
                if (!apps.TryGetValue(appId, out app))
                {
                    app = new Dictionary<string, object>
                    {
                        { "id", appId },
                        { "displayName", processName },
                        { "executablePath", appId.IndexOf('\\') >= 0 ? appId : null },
                        { "isRunning", true },
                        { "windows", new List<Dictionary<string, object>>() }
                    };
                    apps[appId] = app;
                }
                ((List<Dictionary<string, object>>)app["windows"]).Add(window);
            }

            AddStartMenuShortcuts(apps);
            AddAppPathsRegistryEntries(apps);
            AddUninstallIcons(apps);

            List<Dictionary<string, object>> result = new List<Dictionary<string, object>>(apps.Values);
            result.Sort(delegate(Dictionary<string, object> a, Dictionary<string, object> b)
            {
                return string.Compare(WireUtil.StringValue(WireUtil.Get(a, "displayName"), WireUtil.StringValue(a["id"])), WireUtil.StringValue(WireUtil.Get(b, "displayName"), WireUtil.StringValue(b["id"])), StringComparison.OrdinalIgnoreCase);
            });
            return result;
        }

        internal object LaunchApp(Dictionary<string, object> parameters)
        {
            string requested = WireUtil.StringValue(WireUtil.Get(parameters, "app", WireUtil.Get(parameters, "id", WireUtil.Get(parameters, "name"))));
            if (string.IsNullOrWhiteSpace(requested)) throw new HelperException("launch_app requires an app name, catalog id, shortcut, or executable path", "INVALID_PARAMS");
            long numeric;
            if (long.TryParse(requested, out numeric) && requested.IndexOfAny(new char[] { '\\', '/', '.' }) < 0)
                throw new HelperException("PID identifiers cannot be launched; use an app id or executable path", "INVALID_PARAMS");

            HashSet<long> beforeWindows = CurrentWindowIds();
            string launchTarget = ResolveLaunchTarget(requested);
            if (launchTarget == null) throw new HelperException("Unable to resolve app: " + requested, "APP_NOT_FOUND");

            Process process = null;
            try
            {
                ProcessStartInfo startInfo = new ProcessStartInfo();
                startInfo.FileName = launchTarget;
                string launchArgs = WireUtil.StringValue(WireUtil.Get(parameters, "args"));
                if (!string.IsNullOrWhiteSpace(launchArgs)) startInfo.Arguments = launchArgs;
                startInfo.UseShellExecute = !launchTarget.EndsWith(".exe", StringComparison.OrdinalIgnoreCase);
                process = Process.Start(startInfo);
            }
            catch (Exception ex)
            {
                throw new HelperException("Failed to launch " + requested + ": " + ex.Message, "LAUNCH_FAILED", true);
            }

            int pid = 0;
            if (process != null)
            {
                try
                {
                    pid = process.Id;
                    process.WaitForInputIdle(5000);
                }
                catch { }
            }

            Dictionary<string, object> launchedWindow = null;
            DateTime deadline = DateTime.UtcNow.AddSeconds(6);
            while (DateTime.UtcNow < deadline)
            {
                List<Dictionary<string, object>> windows = ListWindows();
                foreach (Dictionary<string, object> window in windows)
                {
                    int windowPid = WireUtil.Int32Value(WireUtil.Get(window, "processId"));
                    long windowId = WireUtil.Int64Value(window["id"]);
                    bool matchesPid = pid != 0 && windowPid == pid;
                    bool matchesTarget = string.Equals(WireUtil.StringValue(window["app"], ""), launchTarget, StringComparison.OrdinalIgnoreCase);
                    bool isNew = !beforeWindows.Contains(windowId);
                    if (matchesPid || matchesTarget || isNew)
                    {
                        launchedWindow = window;
                        break;
                    }
                }
                if (launchedWindow != null) break;
                Thread.Sleep(150);
            }

            if (launchedWindow != null)
            {
                try { ActivateWindowHandle(new IntPtr(WireUtil.Int64Value(launchedWindow["id"]))); }
                catch (Exception ex) { Program.Log("launch activation warning: " + ex.Message); }
            }
            Dictionary<string, object> result = new Dictionary<string, object>();
            result["app"] = requested;
            result["launchTarget"] = launchTarget;
            result["processId"] = pid == 0 ? (object)null : pid;
            result["window"] = launchedWindow;
            result["launched"] = true;
            return result;
        }

        internal object ActivateWindow(Dictionary<string, object> parameters)
        {
            long id = WireUtil.WindowId(parameters);
            IntPtr hwnd = new IntPtr(id);
            ActivateWindowHandle(hwnd);
            return GetWindowByHandle(hwnd, true);
        }

        internal void ActivateWindowHandle(IntPtr hwnd)
        {
            if (!NativeMethods.IsWindow(hwnd)) throw new HelperException("Window is no longer available", "WINDOW_GONE", true);
            if (NativeMethods.IsIconic(hwnd)) NativeMethods.ShowWindow(hwnd, NativeMethods.SW_RESTORE);

            uint targetPid;
            uint foregroundPid;
            uint targetThread = NativeMethods.GetWindowThreadProcessId(hwnd, out targetPid);
            IntPtr foreground = NativeMethods.GetForegroundWindow();
            uint foregroundThread = foreground == IntPtr.Zero ? 0 : NativeMethods.GetWindowThreadProcessId(foreground, out foregroundPid);
            uint currentThread = NativeMethods.GetCurrentThreadId();
            bool attachedTarget = false;
            bool attachedForeground = false;
            try
            {
                if (targetThread != 0 && targetThread != currentThread) attachedTarget = NativeMethods.AttachThreadInput(currentThread, targetThread, true);
                if (foregroundThread != 0 && foregroundThread != currentThread && foregroundThread != targetThread) attachedForeground = NativeMethods.AttachThreadInput(currentThread, foregroundThread, true);
                NativeMethods.BringWindowToTop(hwnd);
                NativeMethods.SetForegroundWindow(hwnd);
            }
            finally
            {
                if (attachedTarget) NativeMethods.AttachThreadInput(currentThread, targetThread, false);
                if (attachedForeground) NativeMethods.AttachThreadInput(currentThread, foregroundThread, false);
            }

            Thread.Sleep(80);
            IntPtr foregroundNow = NativeMethods.GetForegroundWindow();
            if (foregroundNow != hwnd && NativeMethods.GetAncestor(foregroundNow, NativeMethods.GA_ROOT) != NativeMethods.GetAncestor(hwnd, NativeMethods.GA_ROOT))
                throw new HelperException("Unable to move target window to the foreground", "ACTIVATION_FAILED", true);
        }

        internal IntPtr ResolveWindowHandle(Dictionary<string, object> parameters)
        {
            long id = WireUtil.WindowId(parameters);
            IntPtr hwnd = new IntPtr(id);
            if (!NativeMethods.IsWindow(hwnd)) throw new HelperException("Window is no longer available", "WINDOW_GONE", true);
            return hwnd;
        }

        private static bool EnumWindowCallback(IntPtr hwnd, IntPtr lParam)
        {
            if (_enumResults != null) _enumResults.Add(hwnd);
            return true;
        }

        private static List<IntPtr> EnumerateTopLevelWindows()
        {
            _enumResults = new List<IntPtr>();
            NativeMethods.EnumWindows(EnumCallback, IntPtr.Zero);
            List<IntPtr> result = _enumResults;
            _enumResults = null;
            return result;
        }

        private HashSet<long> CurrentWindowIds()
        {
            HashSet<long> ids = new HashSet<long>();
            foreach (IntPtr hwnd in EnumerateTopLevelWindows()) ids.Add(hwnd.ToInt64());
            return ids;
        }

        private Dictionary<string, object> DescribeWindow(IntPtr hwnd, bool includeEmptyTitle)
        {
            if (!NativeMethods.IsWindow(hwnd) || !NativeMethods.IsWindowVisible(hwnd)) return null;
            uint cloaked;
            try
            {
                if (NativeMethods.DwmGetWindowAttribute(hwnd, NativeMethods.DWMWA_CLOAKED, out cloaked, sizeof(uint)) == 0 && cloaked != 0) return null;
            }
            catch { }

            NativeMethods.RECT physical;
            try { physical = DpiAndCoords.GetWindowPhysicalRect(hwnd); }
            catch { return null; }
            if (physical.Width <= 0 || physical.Height <= 0) return null;

            int titleLength = NativeMethods.GetWindowTextLengthW(hwnd);
            StringBuilder titleBuffer = new StringBuilder(titleLength + 1);
            NativeMethods.GetWindowTextW(hwnd, titleBuffer, titleBuffer.Capacity);
            string title = titleBuffer.ToString();
            if (!includeEmptyTitle && title.Length == 0) return null;

            uint pid;
            NativeMethods.GetWindowThreadProcessId(hwnd, out pid);
            ProcessIdentity identity = GetProcessIdentity(pid);
            double scale = DpiAndCoords.GetScaleFactorForWindow(hwnd);
            NativeMethods.RECT logical = DpiAndCoords.PhysicalToLogical(physical, scale);
            string processName = identity.ProcessName ?? "unknown";
            string app = identity.ExecutablePath ?? processName;

            Dictionary<string, object> bounds = new Dictionary<string, object>
            {
                { "x", logical.Left },
                { "y", logical.Top },
                { "width", logical.Width },
                { "height", logical.Height }
            };
            Dictionary<string, object> window = new Dictionary<string, object>
            {
                { "app", app },
                { "id", hwnd.ToInt64() },
                { "title", title },
                { "processId", (int)pid },
                { "processName", processName },
                { "bounds", bounds },
                { "focused", NativeMethods.GetForegroundWindow() == hwnd },
                { "minimized", NativeMethods.IsIconic(hwnd) },
                { "dpi", (int)DpiAndCoords.GetDpiForWindowSafe(hwnd) }
            };
            return window;
        }

        private ProcessIdentity GetProcessIdentity(uint pid)
        {
            ProcessIdentity identity = new ProcessIdentity();
            identity.ProcessId = pid;
            try
            {
                Process process = Process.GetProcessById((int)pid);
                identity.ProcessName = process.ProcessName;
            }
            catch { }

            IntPtr handle = NativeMethods.OpenProcess(NativeMethods.PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
            if (handle != IntPtr.Zero)
            {
                try
                {
                    uint capacity = 1024;
                    StringBuilder path = new StringBuilder((int)capacity);
                    if (NativeMethods.QueryFullProcessImageNameW(handle, 0, path, ref capacity)) identity.ExecutablePath = path.ToString();
                }
                finally
                {
                    NativeMethods.CloseHandle(handle);
                }
            }
            return identity;
        }

        private static void AddStartMenuShortcuts(Dictionary<string, Dictionary<string, object>> apps)
        {
            int remaining = 220;
            string[] roots = new string[]
            {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonStartMenu), "Programs"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.StartMenu), "Programs")
            };
            HashSet<string> seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (string root in roots)
            {
                if (!Directory.Exists(root)) continue;
                foreach (string shortcut in EnumerateFilesBounded(root, "*.lnk", 4, remaining))
                {
                    if (remaining-- <= 0) break;
                    if (!seen.Add(shortcut)) continue;
                    string name = Path.GetFileNameWithoutExtension(shortcut);
                    AddCatalogApp(apps, shortcut, name, shortcut, false);
                }
            }
        }

        private static IEnumerable<string> EnumerateFilesBounded(string root, string pattern, int depth, int max)
        {
            List<string> results = new List<string>();
            Stack<KeyValuePair<string, int>> pending = new Stack<KeyValuePair<string, int>>();
            pending.Push(new KeyValuePair<string, int>(root, depth));
            while (pending.Count > 0 && results.Count < max)
            {
                KeyValuePair<string, int> item = pending.Pop();
                string[] files;
                try { files = Directory.GetFiles(item.Key, pattern); }
                catch { files = new string[0]; }
                foreach (string file in files)
                {
                    results.Add(file);
                    if (results.Count >= max) break;
                }
                if (item.Value > 0)
                {
                    string[] dirs;
                    try { dirs = Directory.GetDirectories(item.Key); }
                    catch { dirs = new string[0]; }
                    foreach (string dir in dirs) pending.Push(new KeyValuePair<string, int>(dir, item.Value - 1));
                }
            }
            return results;
        }

        private static void AddAppPathsRegistryEntries(Dictionary<string, Dictionary<string, object>> apps)
        {
            string[] roots = new string[]
            {
                @"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths",
                @"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\App Paths"
            };
            int count = 0;
            foreach (string root in roots)
            {
                using (RegistryKey parent = Registry.LocalMachine.OpenSubKey(root, false))
                {
                    if (parent == null) continue;
                    foreach (string sub in parent.GetSubKeyNames())
                    {
                        if (++count > 180) return;
                        using (RegistryKey key = parent.OpenSubKey(sub, false))
                        {
                            if (key == null) continue;
                            string exe = key.GetValue(null) as string;
                            if (string.IsNullOrWhiteSpace(exe) || exe.IndexOf(".exe", StringComparison.OrdinalIgnoreCase) < 0) continue;
                            exe = exe.Trim('"');
                            string name = Path.GetFileNameWithoutExtension(exe);
                            AddCatalogApp(apps, exe, name, exe, false);
                        }
                    }
                }
            }
        }

        private static void AddUninstallIcons(Dictionary<string, Dictionary<string, object>> apps)
        {
            string[] roots = new string[]
            {
                @"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall",
                @"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall"
            };
            int count = 0;
            foreach (string root in roots)
            {
                using (RegistryKey parent = Registry.LocalMachine.OpenSubKey(root, false))
                {
                    if (parent == null) continue;
                    foreach (string sub in parent.GetSubKeyNames())
                    {
                        if (++count > 120) return;
                        using (RegistryKey key = parent.OpenSubKey(sub, false))
                        {
                            if (key == null) continue;
                            string displayName = key.GetValue("DisplayName") as string;
                            string icon = key.GetValue("DisplayIcon") as string;
                            if (string.IsNullOrWhiteSpace(displayName) || string.IsNullOrWhiteSpace(icon)) continue;
                            icon = icon.Trim('"');
                            int comma = icon.LastIndexOf(",-");
                            if (comma > 0) icon = icon.Substring(0, comma).Trim('"');
                            if (icon.IndexOf(".exe", StringComparison.OrdinalIgnoreCase) < 0) continue;
                            AddCatalogApp(apps, icon, displayName, icon, false);
                        }
                    }
                }
            }
        }

        private static void AddCatalogApp(Dictionary<string, Dictionary<string, object>> apps, string id, string displayName, string executablePath, bool running)
        {
            if (string.IsNullOrWhiteSpace(id) || apps.ContainsKey(id)) return;
            apps[id] = new Dictionary<string, object>
            {
                { "id", id },
                { "displayName", displayName },
                { "executablePath", executablePath },
                { "isRunning", running },
                { "windows", new List<Dictionary<string, object>>() }
            };
        }

        private string ResolveLaunchTarget(string requested)
        {
            if (File.Exists(requested)) return requested;
            string systemCandidate = Path.Combine(Environment.SystemDirectory, requested);
            if (File.Exists(systemCandidate)) return systemCandidate;
            if (!requested.EndsWith(".exe", StringComparison.OrdinalIgnoreCase))
            {
                string systemExe = Path.Combine(Environment.SystemDirectory, requested + ".exe");
                if (File.Exists(systemExe)) return systemExe;
            }
            string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
            foreach (string rawDir in pathEnv.Split(Path.PathSeparator))
            {
                string dir = rawDir == null ? "" : rawDir.Trim().Trim('"');
                if (dir.Length == 0) continue;
                try
                {
                    string candidate = Path.Combine(dir, requested);
                    if (File.Exists(candidate)) return candidate;
                    if (!requested.EndsWith(".exe", StringComparison.OrdinalIgnoreCase))
                    {
                        string exeCandidate = Path.Combine(dir, requested + ".exe");
                        if (File.Exists(exeCandidate)) return exeCandidate;
                    }
                }
                catch { }
            }
            List<Dictionary<string, object>> apps = ListApps();
            string requestedExe = Path.GetFileNameWithoutExtension(requested);
            foreach (Dictionary<string, object> app in apps)
            {
                string id = WireUtil.StringValue(app["id"]);
                string display = WireUtil.StringValue(WireUtil.Get(app, "displayName"));
                string executable = WireUtil.StringValue(WireUtil.Get(app, "executablePath"));
                if (string.Equals(id, requested, StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(display, requested, StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(Path.GetFileNameWithoutExtension(executable ?? ""), requestedExe, StringComparison.OrdinalIgnoreCase))
                {
                    if (!string.IsNullOrWhiteSpace(executable)) return executable;
                    return id;
                }
            }
            return null;
        }
    }
}
