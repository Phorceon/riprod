using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

namespace SkydiveNative
{
    internal static class Native
    {
        [DllImport("shcore.dll")] public static extern int SetProcessDpiAwareness(int value);
        [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
        [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
        [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
        [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hWnd);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int max);
        [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
        [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
        [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
        [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
        [DllImport("user32.dll")] public static extern int GetSystemMetrics(int nIndex);
        [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
        [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT pt);
        [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vKey);
        [DllImport("user32.dll")] public static extern uint MapVirtualKey(uint uCode, uint uMapType);
        [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

        public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

        [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
        [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }

        [StructLayout(LayoutKind.Sequential)]
        public struct INPUT
        {
            public uint type;
            public InputUnion u;
        }

        [StructLayout(LayoutKind.Explicit)]
        public struct InputUnion
        {
            [FieldOffset(0)] public MOUSEINPUT mi;
            [FieldOffset(0)] public KEYBDINPUT ki;
            [FieldOffset(0)] public HARDWAREINPUT hi;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct MOUSEINPUT
        {
            public int dx, dy;
            public uint mouseData, dwFlags, time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct KEYBDINPUT
        {
            public ushort wVk, wScan;
            public uint dwFlags, time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct HARDWAREINPUT
        {
            public uint uMsg;
            public ushort wParamL, wParamH;
        }

        public const uint INPUT_MOUSE = 0;
        public const uint INPUT_KEYBOARD = 1;
        public const uint MOUSEEVENTF_MOVE = 0x0001;
        public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
        public const uint MOUSEEVENTF_LEFTUP = 0x0004;
        public const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
        public const uint MOUSEEVENTF_RIGHTUP = 0x0010;
        public const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
        public const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
        public const uint MOUSEEVENTF_WHEEL = 0x0800;
        public const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
        public const uint KEYEVENTF_KEYUP = 0x0002;
        public const uint KEYEVENTF_UNICODE = 0x0004;
        public const uint KEYEVENTF_SCANCODE = 0x0008;
    }

    internal static class Program
    {
        private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 64 * 1024 * 1024 };
        private static readonly ImageCodecInfo JpegCodec = FindJpegCodec();

        private static readonly Dictionary<string, ushort> KeyMap = new Dictionary<string, ushort>(StringComparer.OrdinalIgnoreCase)
        {
            { "enter", 0x0D }, { "return", 0x0D }, { "esc", 0x1B }, { "escape", 0x1B },
            { "tab", 0x09 }, { "space", 0x20 }, { "backspace", 0x08 }, { "delete", 0x2E }, { "del", 0x2E },
            { "shift", 0x10 }, { "lshift", 0xA0 }, { "ctrl", 0x11 }, { "control", 0x11 }, { "alt", 0x12 }, { "win", 0x5B },
            { "up", 0x26 }, { "down", 0x28 }, { "left", 0x25 }, { "right", 0x27 },
            { "home", 0x24 }, { "end", 0x23 }, { "pageup", 0x21 }, { "pagedown", 0x22 },
            { "f1", 0x70 }, { "f2", 0x71 }, { "f3", 0x72 }, { "f4", 0x73 }, { "f5", 0x74 }, { "f6", 0x75 },
            { "f7", 0x76 }, { "f8", 0x77 }, { "f9", 0x78 }, { "f10", 0x79 }, { "f11", 0x7A }, { "f12", 0x7B }
        };

        private static ImageCodecInfo FindJpegCodec()
        {
            foreach (var c in ImageCodecInfo.GetImageEncoders())
                if (c.MimeType == "image/jpeg") return c;
            return null;
        }

        private static int Main()
        {
            try { Native.SetProcessDpiAwareness(2); } catch { }
            Console.InputEncoding = Encoding.UTF8;
            Console.OutputEncoding = new UTF8Encoding(false);
            Console.WriteLine("{\"event\":\"ready\",\"pid\":" + Process.GetCurrentProcess().Id + "}");
            Console.Out.Flush();

            string line;
            while ((line = Console.ReadLine()) != null)
            {
                if (string.IsNullOrWhiteSpace(line)) continue;
                int id = 0;
                try
                {
                    var req = Json.Deserialize<Dictionary<string, object>>(line);
                    if (req.ContainsKey("id")) id = Convert.ToInt32(req["id"]);
                    string op = req.ContainsKey("op") ? Convert.ToString(req["op"]) : "";
                    var p = req.ContainsKey("params") && req["params"] is Dictionary<string, object>
                        ? (Dictionary<string, object>)req["params"]
                        : new Dictionary<string, object>();

                    object result = Dispatch(op, p);
                    WriteJson(new Dictionary<string, object> { { "id", id }, { "ok", true }, { "result", result } });
                    if (op == "close") break;
                }
                catch (Exception ex)
                {
                    WriteJson(new Dictionary<string, object> { { "id", id }, { "ok", false }, { "error", ex.Message } });
                }
            }
            return 0;
        }

        private static void WriteJson(object obj)
        {
            Console.WriteLine(Json.Serialize(obj));
            Console.Out.Flush();
        }

        private static object Dispatch(string op, Dictionary<string, object> p)
        {
            switch (op)
            {
                case "ping": return new Dictionary<string, object> { { "pid", Process.GetCurrentProcess().Id }, { "ok", true } };
                case "windows": return ListWindows();
                case "capture": return CaptureFrame(p);
                case "activate": return ActivateWindow(p);
                case "launch": return LaunchApp(p);
                case "exec": return ExecuteBatch(p);
                case "release_all": return ReleaseAllInputs();
                case "close": return new Dictionary<string, object> { { "closed", true } };
                default: throw new InvalidOperationException("Unknown op: " + op);
            }
        }

        private static List<Dictionary<string, object>> ListWindows()
        {
            var list = new List<Dictionary<string, object>>();
            IntPtr fg = Native.GetForegroundWindow();
            Native.EnumWindows((hWnd, lParam) =>
            {
                if (!Native.IsWindowVisible(hWnd)) return true;
                int len = Native.GetWindowTextLength(hWnd);
                if (len <= 0) return true;
                var sb = new StringBuilder(len + 1);
                Native.GetWindowText(hWnd, sb, sb.Capacity);
                string title = sb.ToString();
                if (string.IsNullOrWhiteSpace(title)) return true;
                Native.RECT r;
                if (!Native.GetWindowRect(hWnd, out r)) return true;
                int w = r.Right - r.Left, h = r.Bottom - r.Top;
                if (w < 64 || h < 64) return true;
                uint pid;
                Native.GetWindowThreadProcessId(hWnd, out pid);
                string proc = "";
                try { proc = Process.GetProcessById((int)pid).ProcessName; } catch { }
                list.Add(new Dictionary<string, object>
                {
                    { "id", hWnd.ToInt64() }, { "title", title }, { "process", proc },
                    { "x", r.Left }, { "y", r.Top }, { "w", w }, { "h", h },
                    { "focused", hWnd == fg }
                });
                return true;
            }, IntPtr.Zero);
            return list;
        }

        private static IntPtr ResolveWindow(object hint)
        {
            if (hint == null) return IntPtr.Zero;
            if (hint is int || hint is long) return new IntPtr(Convert.ToInt64(hint));
            string needle = Convert.ToString(hint).Trim().ToLowerInvariant();
            if (string.IsNullOrEmpty(needle)) return IntPtr.Zero;
            long parsed;
            if (long.TryParse(needle, out parsed)) return new IntPtr(parsed);
            foreach (var w in ListWindows())
            {
                string t = Convert.ToString(w["title"]).ToLowerInvariant();
                string pr = Convert.ToString(w["process"]).ToLowerInvariant();
                if (t.Contains(needle) || pr.Contains(needle))
                    return new IntPtr(Convert.ToInt64(w["id"]));
            }
            return IntPtr.Zero;
        }

        private static object ActivateWindow(Dictionary<string, object> p)
        {
            IntPtr h = ResolveWindow(p.ContainsKey("window") ? p["window"] : null);
            if (h == IntPtr.Zero) throw new InvalidOperationException("Window not found");
            if (Native.IsIconic(h)) Native.ShowWindow(h, 9);
            Native.SetForegroundWindow(h);
            return new Dictionary<string, object> { { "id", h.ToInt64() }, { "activated", true } };
        }

        private static object LaunchApp(Dictionary<string, object> p)
        {
            string app = p.ContainsKey("app") ? Convert.ToString(p["app"]) : "";
            if (string.IsNullOrWhiteSpace(app)) throw new InvalidOperationException("app is required");
            var proc = Process.Start(new ProcessStartInfo { FileName = app, UseShellExecute = true });
            return new Dictionary<string, object> { { "launched", app }, { "pid", proc != null ? proc.Id : 0 } };
        }

        private static string ComputeDHash(Bitmap bmp)
        {
            ulong hash = 0;
            using (var tiny = new Bitmap(9, 8, PixelFormat.Format24bppRgb))
            {
                using (var g = Graphics.FromImage(tiny))
                {
                    g.InterpolationMode = InterpolationMode.Bilinear;
                    g.DrawImage(bmp, 0, 0, 9, 8);
                }
                int bit = 0;
                for (int y = 0; y < 8; y++)
                {
                    for (int x = 0; x < 8; x++)
                    {
                        Color c1 = tiny.GetPixel(x, y);
                        Color c2 = tiny.GetPixel(x + 1, y);
                        int l1 = (c1.R * 30 + c1.G * 59 + c1.B * 11);
                        int l2 = (c2.R * 30 + c2.G * 59 + c2.B * 11);
                        if (l1 > l2) hash |= (1UL << bit);
                        bit++;
                    }
                }
            }
            return hash.ToString("x16");
        }

        private static object CaptureFrame(Dictionary<string, object> p)
        {
            var sw = Stopwatch.StartNew();
            int maxSide = p.ContainsKey("max_side") ? Math.Max(128, Convert.ToInt32(p["max_side"])) : 512;
            long quality = p.ContainsKey("quality") ? Math.Max(30, Math.Min(95, Convert.ToInt64(p["quality"]))) : 72;

            int x = 0, y = 0, w = Native.GetSystemMetrics(0), h = Native.GetSystemMetrics(1);
            bool focused = true;
            if (p.ContainsKey("window") && p["window"] != null)
            {
                IntPtr hwnd = ResolveWindow(p["window"]);
                if (hwnd == IntPtr.Zero) throw new InvalidOperationException("Window not found for capture");
                focused = (hwnd == Native.GetForegroundWindow());
                Native.RECT r;
                if (!Native.GetWindowRect(hwnd, out r)) throw new InvalidOperationException("GetWindowRect failed");
                x = r.Left; y = r.Top; w = Math.Max(1, r.Right - r.Left); h = Math.Max(1, r.Bottom - r.Top);
            }

            double scale = Math.Min(1.0, (double)maxSide / Math.Max(w, h));
            int outW = Math.Max(1, (int)Math.Round(w * scale));
            int outH = Math.Max(1, (int)Math.Round(h * scale));

            byte[] jpeg;
            string dhash;
            using (var raw = new Bitmap(w, h, PixelFormat.Format24bppRgb))
            {
                using (var g = Graphics.FromImage(raw))
                    g.CopyFromScreen(x, y, 0, 0, new Size(w, h), CopyPixelOperation.SourceCopy);

                Bitmap target = raw;
                Bitmap resized = null;
                try
                {
                    if (outW != w || outH != h)
                    {
                        resized = new Bitmap(outW, outH, PixelFormat.Format24bppRgb);
                        using (var gr = Graphics.FromImage(resized))
                        {
                            gr.InterpolationMode = InterpolationMode.Bilinear;
                            gr.DrawImage(raw, 0, 0, outW, outH);
                        }
                        target = resized;
                    }
                    dhash = ComputeDHash(target);
                    using (var ms = new MemoryStream())
                    {
                        if (JpegCodec != null)
                        {
                            var ep = new EncoderParameters(1);
                            ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, quality);
                            target.Save(ms, JpegCodec, ep);
                        }
                        else
                        {
                            target.Save(ms, ImageFormat.Jpeg);
                        }
                        jpeg = ms.ToArray();
                    }
                }
                finally
                {
                    if (resized != null) resized.Dispose();
                }
            }

            sw.Stop();
            return new Dictionary<string, object>
            {
                { "width", outW }, { "height", outH },
                { "rect", new Dictionary<string, object> { { "x", x }, { "y", y }, { "w", w }, { "h", h } } },
                { "focused", focused },
                { "dhash", dhash },
                { "bytes_len", jpeg.Length },
                { "capture_ms", Math.Round(sw.Elapsed.TotalMilliseconds, 1) },
                { "base64", Convert.ToBase64String(jpeg) }
            };
        }

        private static object ReleaseAllInputs()
        {
            ushort[] vks = new ushort[] { 0x57, 0x41, 0x53, 0x44, 0x20, 0x10, 0x11, 0x12 };
            foreach (var vk in vks) SendKey(vk, true);
            SendMouseFlag(Native.MOUSEEVENTF_LEFTUP);
            SendMouseFlag(Native.MOUSEEVENTF_RIGHTUP);
            SendMouseFlag(Native.MOUSEEVENTF_MIDDLEUP);
            return new Dictionary<string, object> { { "released", true } };
        }

        private static ushort ResolveVk(string name)
        {
            string k = (name ?? "").Trim().ToLowerInvariant();
            ushort vk;
            if (KeyMap.TryGetValue(k, out vk)) return vk;
            if (k.Length == 1)
            {
                char c = char.ToUpperInvariant(k[0]);
                if ((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')) return (ushort)c;
            }
            throw new InvalidOperationException("Unsupported key: " + name);
        }

        private static void SendKey(ushort vk, bool up)
        {
            ushort scan = (ushort)Native.MapVirtualKey(vk, 0);
            uint flags = Native.KEYEVENTF_SCANCODE | (up ? Native.KEYEVENTF_KEYUP : 0);
            if (vk == 0x25 || vk == 0x26 || vk == 0x27 || vk == 0x28 || vk == 0x2E || vk == 0x24 || vk == 0x23 || vk == 0x21 || vk == 0x22)
                flags |= Native.KEYEVENTF_EXTENDEDKEY;
            var inp = new Native.INPUT[]
            {
                new Native.INPUT
                {
                    type = Native.INPUT_KEYBOARD,
                    u = new Native.InputUnion { ki = new Native.KEYBDINPUT { wVk = vk, wScan = scan, dwFlags = flags } }
                }
            };
            Native.SendInput(1, inp, Marshal.SizeOf(typeof(Native.INPUT)));
        }

        private static void SendMouseFlag(uint flag, uint data = 0, int dx = 0, int dy = 0)
        {
            var inp = new Native.INPUT[]
            {
                new Native.INPUT
                {
                    type = Native.INPUT_MOUSE,
                    u = new Native.InputUnion { mi = new Native.MOUSEINPUT { dx = dx, dy = dy, mouseData = data, dwFlags = flag } }
                }
            };
            Native.SendInput(1, inp, Marshal.SizeOf(typeof(Native.INPUT)));
        }

        private static void SendUnicodeChar(char ch, int holdMs = 0)
        {
            if (ch == '\n')
            {
                SendKey(0x0D, false);
                if (holdMs > 0) Thread.Sleep(holdMs);
                SendKey(0x0D, true);
                return;
            }
            var down = new Native.INPUT[] { new Native.INPUT { type = Native.INPUT_KEYBOARD, u = new Native.InputUnion { ki = new Native.KEYBDINPUT { wScan = ch, dwFlags = Native.KEYEVENTF_UNICODE } } } };
            var up = new Native.INPUT[] { new Native.INPUT { type = Native.INPUT_KEYBOARD, u = new Native.InputUnion { ki = new Native.KEYBDINPUT { wScan = ch, dwFlags = Native.KEYEVENTF_UNICODE | Native.KEYEVENTF_KEYUP } } } };
            Native.SendInput(1, down, Marshal.SizeOf(typeof(Native.INPUT)));
            if (holdMs > 0) Thread.Sleep(holdMs);
            Native.SendInput(1, up, Marshal.SizeOf(typeof(Native.INPUT)));
        }

        private static void SendUnicodeText(string text)
        {
            if (string.IsNullOrEmpty(text)) return;
            var list = new List<Native.INPUT>(text.Length * 2);
            foreach (char ch in text)
            {
                list.Add(new Native.INPUT { type = Native.INPUT_KEYBOARD, u = new Native.InputUnion { ki = new Native.KEYBDINPUT { wScan = ch, dwFlags = Native.KEYEVENTF_UNICODE } } });
                list.Add(new Native.INPUT { type = Native.INPUT_KEYBOARD, u = new Native.InputUnion { ki = new Native.KEYBDINPUT { wScan = ch, dwFlags = Native.KEYEVENTF_UNICODE | Native.KEYEVENTF_KEYUP } } });
            }
            Native.SendInput((uint)list.Count, list.ToArray(), Marshal.SizeOf(typeof(Native.INPUT)));
        }

        private static char QwertyNeighbor(char ch, Random rng)
        {
            string[] map = {
                "a:qwsz","b:vghn","c:xdfv","d:erfcxs","e:wsdr","f:rtgvcd","g:tyhbvf",
                "h:yujnbg","i:ujko","j:uikmnh","k:iolmj","l:opk","m:njk","n:bhjm",
                "o:iklp","p:ol","q:wa","r:edft","s:wedxza","t:rfgy","u:yhji",
                "v:cfgb","w:qase","x:zsdc","y:tghu","z:asx"
            };
            char lower = char.ToLowerInvariant(ch);
            string pool = "etaoin";
            foreach (string entry in map) { if (entry[0] == lower) { pool = entry.Substring(2); break; } }
            char pick = pool[rng.Next(pool.Length)];
            return char.IsUpper(ch) ? char.ToUpperInvariant(pick) : pick;
        }

        private static void SendHumanText(string text, int wpm, double typoRate, bool abortOnEscape)
        {
            if (string.IsNullOrEmpty(text)) return;
            int clampedWpm = Math.Max(20, Math.Min(200, wpm));
            double baseMs = 60000.0 / (clampedWpm * 5.0);
            var rng = new Random();
            string clean = text.Replace("\r", "");
            double burstMult = 1.0;
            for (int i = 0; i < clean.Length; i++)
            {
                char ch = clean[i];
                if (i % 7 == 0) burstMult = 0.78 + rng.NextDouble() * 0.44;
                if (abortOnEscape && (Native.GetAsyncKeyState(0x1B) & 0x8000) != 0)
                    throw new OperationCanceledException("USER_ESCAPE_INTERRUPT");

                if (typoRate > 0 && char.IsLetter(ch) && rng.NextDouble() < typoRate)
                {
                    int overshoot = Math.Min(clean.Length - i - 1, rng.NextDouble() < 0.45 ? 0 : (rng.NextDouble() < 0.7 ? 1 : 2));
                    SendUnicodeChar(QwertyNeighbor(ch, rng), rng.Next(20, 42));
                    SleepChecked((int)(baseMs * (0.7 + rng.NextDouble() * 0.5)), abortOnEscape);
                    for (int k = 1; k <= overshoot; k++)
                    {
                        SendUnicodeChar(clean[i + k], rng.Next(18, 38));
                        SleepChecked((int)(baseMs * (0.65 + rng.NextDouble() * 0.5)), abortOnEscape);
                    }
                    SleepChecked(rng.Next(160, 420), abortOnEscape);
                    for (int b = 0; b <= overshoot; b++)
                    {
                        SendKey(0x08, false); Thread.Sleep(rng.Next(20, 38)); SendKey(0x08, true);
                        SleepChecked(rng.Next(55, 130), abortOnEscape);
                    }
                    SleepChecked(rng.Next(90, 230), abortOnEscape);
                }

                var tChar = Stopwatch.StartNew();
                int maxHold = Math.Max(12, Math.Min(45, (int)(baseMs * 0.35)));
                int hold = rng.Next(Math.Min(18, maxHold), maxHold + 1);
                SendUnicodeChar(ch, hold);
                double targetGap = baseMs * burstMult * (0.65 + (rng.NextDouble() + rng.NextDouble()) * 0.35);
                char next = i + 1 < clean.Length ? clean[i + 1] : '\0';
                if ((ch == '.' || ch == '!' || ch == '?') && (next == ' ' || next == '\n' || next == '\0'))
                    targetGap += rng.NextDouble() < 0.25 ? rng.Next(2200, 4400) : rng.Next(550, 2050);
                else if (ch == ',' || ch == ';' || ch == ':')
                    targetGap += rng.Next(180, 540);
                else if (ch == '\n')
                    targetGap += next == '\n' ? rng.Next(150, 400) : rng.Next(1400, 3800);
                else if (ch == ' ' && rng.NextDouble() < 0.05)
                    targetGap += rng.Next(450, 1350);
                int sleepMs = (int)Math.Round(targetGap - tChar.Elapsed.TotalMilliseconds);
                if (sleepMs > 0) SleepChecked(sleepMs, abortOnEscape);
            }
        }

        private static List<string> ParseKeyList(Dictionary<string, object> a)
        {
            var outKeys = new List<string>();
            if (a.ContainsKey("keys") && a["keys"] is System.Collections.IEnumerable && !(a["keys"] is string))
            {
                foreach (var item in (System.Collections.IEnumerable)a["keys"])
                    foreach (var part in Convert.ToString(item).Split('+'))
                        if (!string.IsNullOrWhiteSpace(part)) outKeys.Add(part.Trim());
            }
            else if (a.ContainsKey("key"))
            {
                foreach (var part in Convert.ToString(a["key"]).Split('+'))
                    if (!string.IsNullOrWhiteSpace(part)) outKeys.Add(part.Trim());
            }
            return outKeys;
        }

        private static void SleepChecked(int ms, bool abortOnEscape)
        {
            int remaining = Math.Max(0, Math.Min(ms, 8000));
            while (remaining > 0)
            {
                if (abortOnEscape && (Native.GetAsyncKeyState(0x1B) & 0x8000) != 0)
                    throw new OperationCanceledException("USER_ESCAPE_INTERRUPT");
                int slice = Math.Min(remaining, 25);
                Thread.Sleep(slice);
                remaining -= slice;
            }
        }

        private static object ExecuteBatch(Dictionary<string, object> p)
        {
            bool abortOnEscape = !p.ContainsKey("abort_on_escape") || Convert.ToBoolean(p["abort_on_escape"]);
            var rawActions = p.ContainsKey("actions") ? p["actions"] as System.Collections.IEnumerable : null;
            if (rawActions == null) throw new InvalidOperationException("actions array is required");

            var results = new List<Dictionary<string, object>>();
            var swAll = Stopwatch.StartNew();
            foreach (var obj in rawActions)
            {
                var a = obj as Dictionary<string, object>;
                if (a == null || !a.ContainsKey("op")) continue;
                string op = Convert.ToString(a["op"]).ToLowerInvariant();
                var sw = Stopwatch.StartNew();
                var heldVks = new List<ushort>();
                uint heldMouseUp = 0;
                try
                {
                    switch (op)
                    {
                        case "click":
                        {
                            int cx = Convert.ToInt32(a["x"]), cy = Convert.ToInt32(a["y"]);
                            string btn = a.ContainsKey("button") ? Convert.ToString(a["button"]).ToLowerInvariant() : "left";
                            int count = a.ContainsKey("count") ? Math.Max(1, Math.Min(3, Convert.ToInt32(a["count"]))) : 1;
                            uint down = btn == "right" ? Native.MOUSEEVENTF_RIGHTDOWN : (btn == "middle" ? Native.MOUSEEVENTF_MIDDLEDOWN : Native.MOUSEEVENTF_LEFTDOWN);
                            uint up = btn == "right" ? Native.MOUSEEVENTF_RIGHTUP : (btn == "middle" ? Native.MOUSEEVENTF_MIDDLEUP : Native.MOUSEEVENTF_LEFTUP);
                            Native.SetCursorPos(cx, cy);
                            Thread.Sleep(15);
                            for (int i = 0; i < count; i++)
                            {
                                SendMouseFlag(down);
                                Thread.Sleep(25);
                                SendMouseFlag(up);
                                if (i + 1 < count) Thread.Sleep(45);
                            }
                            break;
                        }
                        case "move":
                        {
                            Native.SetCursorPos(Convert.ToInt32(a["x"]), Convert.ToInt32(a["y"]));
                            break;
                        }
                        case "drag":
                        {
                            int fx = Convert.ToInt32(a["from_x"]), fy = Convert.ToInt32(a["from_y"]);
                            int tx = Convert.ToInt32(a["to_x"]), ty = Convert.ToInt32(a["to_y"]);
                            int steps = a.ContainsKey("steps") ? Math.Max(2, Math.Min(40, Convert.ToInt32(a["steps"]))) : 12;
                            Native.SetCursorPos(fx, fy);
                            Thread.Sleep(20);
                            SendMouseFlag(Native.MOUSEEVENTF_LEFTDOWN);
                            heldMouseUp = Native.MOUSEEVENTF_LEFTUP;
                            for (int i = 1; i <= steps; i++)
                            {
                                int nx = fx + (int)Math.Round((tx - fx) * (i / (double)steps));
                                int ny = fy + (int)Math.Round((ty - fy) * (i / (double)steps));
                                Native.SetCursorPos(nx, ny);
                                SleepChecked(12, abortOnEscape);
                            }
                            SendMouseFlag(Native.MOUSEEVENTF_LEFTUP);
                            heldMouseUp = 0;
                            break;
                        }
                        case "scroll":
                        {
                            if (a.ContainsKey("x") && a.ContainsKey("y")) Native.SetCursorPos(Convert.ToInt32(a["x"]), Convert.ToInt32(a["y"]));
                            int notches = Convert.ToInt32(a["notches"]);
                            SendMouseFlag(Native.MOUSEEVENTF_WHEEL, unchecked((uint)(notches * 120)));
                            break;
                        }
                        case "type":
                        case "type_human":
                        {
                            string txt = a.ContainsKey("text") ? Convert.ToString(a["text"]) : "";
                            bool human = op == "type_human" || (a.ContainsKey("human") && Convert.ToBoolean(a["human"]));
                            if (human)
                            {
                                int wpm = a.ContainsKey("wpm") ? Convert.ToInt32(a["wpm"]) : 75;
                                double typoRate = a.ContainsKey("typo_rate") ? Convert.ToDouble(a["typo_rate"]) : 0.035;
                                SendHumanText(txt, wpm, typoRate, abortOnEscape);
                            }
                            else
                            {
                                SendUnicodeText(txt);
                            }
                            break;
                        }
                        case "key":
                        {
                            var keys = ParseKeyList(a);
                            foreach (var k in keys) { ushort vk = ResolveVk(k); SendKey(vk, false); heldVks.Add(vk); }
                            Thread.Sleep(30);
                            for (int i = heldVks.Count - 1; i >= 0; i--) SendKey(heldVks[i], true);
                            heldVks.Clear();
                            break;
                        }
                        case "hold_key":
                        {
                            var keys = ParseKeyList(a);
                            int dur = a.ContainsKey("duration_ms") ? Math.Max(40, Math.Min(8000, Convert.ToInt32(a["duration_ms"]))) : 500;
                            foreach (var k in keys) { ushort vk = ResolveVk(k); SendKey(vk, false); heldVks.Add(vk); }
                            SleepChecked(dur, abortOnEscape);
                            for (int i = heldVks.Count - 1; i >= 0; i--) SendKey(heldVks[i], true);
                            heldVks.Clear();
                            break;
                        }
                        case "hold_mouse":
                        {
                            string btn = a.ContainsKey("button") ? Convert.ToString(a["button"]).ToLowerInvariant() : "left";
                            int dur = a.ContainsKey("duration_ms") ? Math.Max(40, Math.Min(8000, Convert.ToInt32(a["duration_ms"]))) : 500;
                            uint down = btn == "right" ? Native.MOUSEEVENTF_RIGHTDOWN : Native.MOUSEEVENTF_LEFTDOWN;
                            uint up = btn == "right" ? Native.MOUSEEVENTF_RIGHTUP : Native.MOUSEEVENTF_LEFTUP;
                            SendMouseFlag(down);
                            heldMouseUp = up;
                            SleepChecked(dur, abortOnEscape);
                            SendMouseFlag(up);
                            heldMouseUp = 0;
                            break;
                        }
                        case "move_relative":
                        {
                            int dx = Convert.ToInt32(a["dx"]), dy = Convert.ToInt32(a["dy"]);
                            int steps = a.ContainsKey("steps") ? Math.Max(1, Math.Min(30, Convert.ToInt32(a["steps"]))) : 8;
                            int sentX = 0, sentY = 0;
                            for (int i = 1; i <= steps; i++)
                            {
                                int tx = (int)Math.Round(dx * (i / (double)steps));
                                int ty = (int)Math.Round(dy * (i / (double)steps));
                                SendMouseFlag(Native.MOUSEEVENTF_MOVE, 0, tx - sentX, ty - sentY);
                                sentX = tx; sentY = ty;
                                if (i < steps) SleepChecked(10, abortOnEscape);
                            }
                            break;
                        }
                        case "jump_place":
                        {
                            int count = a.ContainsKey("count") ? Math.Max(1, Math.Min(12, Convert.ToInt32(a["count"]))) : 1;
                            ushort spaceVk = 0x20;
                            for (int i = 0; i < count; i++)
                            {
                                SendKey(spaceVk, false);
                                heldVks.Add(spaceVk);
                                SleepChecked(115, abortOnEscape);
                                SendMouseFlag(Native.MOUSEEVENTF_RIGHTDOWN);
                                heldMouseUp = Native.MOUSEEVENTF_RIGHTUP;
                                SleepChecked(55, abortOnEscape);
                                SendMouseFlag(Native.MOUSEEVENTF_RIGHTUP);
                                heldMouseUp = 0;
                                SleepChecked(40, abortOnEscape);
                                SendKey(spaceVk, true);
                                heldVks.Clear();
                                if (i + 1 < count) SleepChecked(260, abortOnEscape);
                            }
                            break;
                        }
                        case "wait":
                        {
                            SleepChecked(a.ContainsKey("ms") ? Convert.ToInt32(a["ms"]) : 200, abortOnEscape);
                            break;
                        }
                        case "activate":
                        {
                            ActivateWindow(a);
                            break;
                        }
                        case "launch":
                        {
                            LaunchApp(a);
                            break;
                        }
                        default:
                            throw new InvalidOperationException("Unsupported action op: " + op);
                    }
                    sw.Stop();
                    results.Add(new Dictionary<string, object> { { "op", op }, { "ok", true }, { "ms", Math.Round(sw.Elapsed.TotalMilliseconds, 1) } });
                }
                finally
                {
                    if (heldMouseUp != 0) SendMouseFlag(heldMouseUp);
                    for (int i = heldVks.Count - 1; i >= 0; i--) SendKey(heldVks[i], true);
                }
            }
            swAll.Stop();
            return new Dictionary<string, object> { { "steps", results }, { "elapsed_ms", Math.Round(swAll.Elapsed.TotalMilliseconds, 1) } };
        }
    }
}
