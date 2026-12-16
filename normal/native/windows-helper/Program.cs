using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

namespace OpenCuaHelper
{
    internal static class Program
    {
        internal static readonly object OutputLock = new object();
        internal static StreamWriter Output;
        internal static JavaScriptSerializer Json;
        internal static int ParentPid;
        internal static bool OverlayDisabled;
        internal static OverlayAndSafety Overlay;
        internal static WindowDiscovery Windows;
        internal static CaptureEngine Capture;
        internal static AccessibilityEngine Accessibility;
        internal static InputEngine Input;

        [STAThread]
        private static int Main(string[] args)
        {
            try
            {
                Console.OutputEncoding = new UTF8Encoding(false);
                Console.InputEncoding = new UTF8Encoding(false);
            }
            catch { }

            int parentPid = 0;
            bool noOverlay = string.Equals(Environment.GetEnvironmentVariable("OPEN_CUA_OVERLAY"), "0", StringComparison.OrdinalIgnoreCase);
            for (int i = 0; i < args.Length; i++)
            {
                if (args[i] == "--parent-pid" && i + 1 < args.Length)
                {
                    int.TryParse(args[++i], out parentPid);
                }
                else if (args[i] == "--no-overlay")
                {
                    noOverlay = true;
                }
            }

            ParentPid = parentPid;
            OverlayDisabled = noOverlay;
            Json = new JavaScriptSerializer();
            Json.MaxJsonLength = int.MaxValue;
            Output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
            Output.AutoFlush = true;

            DpiAndCoords.Initialize();
            Overlay = new OverlayAndSafety(!noOverlay);
            Windows = new WindowDiscovery();
            Capture = new CaptureEngine(Windows);
            Accessibility = new AccessibilityEngine();
            Input = new InputEngine(Windows, Capture);

            if (parentPid > 0) StartParentWatchdog(parentPid);
            Log("open-cua-helper ready pid=" + Process.GetCurrentProcess().Id + " parent=" + parentPid);

            bool closeRequested = false;
            string line;
            while (!closeRequested && (line = Console.In.ReadLine()) != null)
            {
                if (line.Trim().Length == 0) continue;
                object requestId = null;
                try
                {
                    Dictionary<string, object> request = Json.Deserialize<Dictionary<string, object>>(line);
                    if (request == null) throw new HelperException("Request must be a JSON object", "INVALID_REQUEST");
                    requestId = WireUtil.Get(request, "id");
                    if (requestId == null) throw new HelperException("Request is missing numeric id", "INVALID_REQUEST");
                    string method = WireUtil.StringValue(WireUtil.Get(request, "method"));
                    if (string.IsNullOrEmpty(method)) throw new HelperException("Request is missing method", "INVALID_REQUEST");
                    Dictionary<string, object> parameters = WireUtil.Object(WireUtil.Get(request, "params")) ?? new Dictionary<string, object>();
                    Dictionary<string, object> meta = WireUtil.Object(WireUtil.Get(request, "meta"));

                    ObserveTurnMetadata(method, meta);
                    object result = Dispatch(method, parameters, meta, out closeRequested);
                    WriteResponse(requestId, true, result, null, null, false);
                }
                catch (Exception ex)
                {
                    string message = ex.Message;
                    string code = null;
                    bool retryable = false;
                    HelperException helper = ex as HelperException;
                    if (helper != null)
                    {
                        code = helper.Code;
                        retryable = helper.Retryable;
                    }
                    Log("request failed: " + ex.ToString());
                    WriteResponse(requestId, false, null, message, code, retryable);
                }
            }

            Cleanup();
            return 0;
        }

        private static object Dispatch(string method, Dictionary<string, object> parameters, Dictionary<string, object> meta, out bool closeRequested)
        {
            closeRequested = false;
            switch (method)
            {
                case "diagnostic_state": return Overlay.GetDiagnosticState();
                case "list_windows": return Windows.ListWindows();
                case "get_window": return Windows.GetWindow(parameters);
                case "list_apps": return Windows.ListApps();
                case "launch_app": return Windows.LaunchApp(parameters);
                case "activate_window": return Windows.ActivateWindow(parameters);
                case "get_window_state": return GetWindowState(parameters);
                case "desktop_get_screenshot": return Capture.CaptureDesktop();
                case "click": return Input.Click(parameters, false);
                case "move": return Input.Move(parameters, false);
                case "drag": return Input.Drag(parameters, false);
                case "scroll": return Input.Scroll(parameters, false);
                case "type_text": return Input.TypeText(parameters, false);
                case "press_key": return Input.PressKey(parameters, false);
                case "hold_key": return Input.HoldKey(parameters, false);
                case "hold_mouse": return Input.HoldMouse(parameters, false);
                case "move_relative": return Input.MoveRelative(parameters, false);
                case "paste": return Input.Paste(parameters, false);
                case "desktop_click": return Input.Click(parameters, true);
                case "desktop_move": return Input.Move(parameters, true);
                case "desktop_drag": return Input.Drag(parameters, true);
                case "desktop_drag_start": return Input.DesktopDragStart(parameters);
                case "desktop_drag_move": return Input.DesktopDragMove(parameters);
                case "desktop_drag_end": return Input.DesktopDragEnd(parameters);
                case "desktop_mouse_down": return Input.DesktopMouseButton(parameters, true);
                case "desktop_mouse_up": return Input.DesktopMouseButton(parameters, false);
                case "desktop_scroll": return Input.Scroll(parameters, true);
                case "desktop_type_text": return Input.TypeText(parameters, true);
                case "desktop_press_key": return Input.PressKey(parameters, true);
                case "desktop_paste": return Input.Paste(parameters, true);
                case "desktop_cancel": return Input.CancelDesktop();
                case "desktop_close": return Input.CloseDesktop();
                case "click_element": return Accessibility.ClickElement(parameters);
                case "set_value": return Accessibility.SetValue(parameters);
                case "scroll_element": return Accessibility.ScrollElement(parameters);
                case "perform_secondary_action": return Accessibility.PerformSecondaryAction(parameters);
                case "end_turn":
                    EndTurn();
                    return new Dictionary<string, object> { { "ended", true } };
                case "close":
                    closeRequested = true;
                    return new Dictionary<string, object> { { "closed", true } };
                default:
                    throw new HelperException("Unknown method: " + method, "UNKNOWN_METHOD");
            }
        }

        private static object GetWindowState(Dictionary<string, object> parameters)
        {
            bool includeScreenshot = WireUtil.BoolValue(WireUtil.Get(parameters, "include_screenshot", WireUtil.Get(parameters, "includeScreenshot")), true);
            bool includeText = WireUtil.BoolValue(WireUtil.Get(parameters, "include_text", WireUtil.Get(parameters, "includeText")), false);
            if (!includeScreenshot && !includeText) throw new HelperException("get_window_state requires include_screenshot and/or include_text", "INVALID_PARAMS");

            long id = WireUtil.WindowId(parameters);
            Dictionary<string, object> window = Windows.GetWindowByHandle(new IntPtr(id), true);
            object screenshots = new object[0];
            object accessibility = null;
            if (includeScreenshot) screenshots = Capture.CaptureWindow(new IntPtr(id));
            if (includeText) accessibility = Accessibility.Capture(new IntPtr(id), parameters);
            Capture.NoteObservedWindow(new IntPtr(id));

            return new Dictionary<string, object>
            {
                { "window", window },
                { "screenshots", screenshots },
                { "accessibility", accessibility },
                { "snapshotRevision", Capture.SnapshotRevision },
                { "capturedAt", UnixMilliseconds() }
            };
        }

        private static void ObserveTurnMetadata(string method, Dictionary<string, object> meta)
        {
            if (meta == null || method == "end_turn" || method == "close") return;
            string sessionId = WireUtil.StringValue(WireUtil.Get(meta, "session_id"));
            string turnId = WireUtil.StringValue(WireUtil.Get(meta, "turn_id"));
            if (string.IsNullOrEmpty(sessionId) && string.IsNullOrEmpty(turnId)) return;
            Overlay.BeginTurn(meta);
        }

        internal static void EndTurn()
        {
            Input.ReleaseHeldMouseButtons();
            Capture.EndTurn();
            Overlay.EndTurn();
        }

        internal static void Cleanup()
        {
            try { Input.ReleaseHeldMouseButtons(); } catch { }
            try { Overlay.Dispose(); } catch { }
        }

        internal static void WriteResponse(object id, bool ok, object result, string error, string code, bool retryable)
        {
            Dictionary<string, object> response = new Dictionary<string, object>();
            response["id"] = id;
            response["ok"] = ok;
            if (ok)
            {
                response["result"] = result;
            }
            else
            {
                response["error"] = error ?? "Unknown error";
                if (!string.IsNullOrEmpty(code)) response["code"] = code;
                if (retryable) response["retryable"] = true;
            }
            lock (OutputLock)
            {
                Output.WriteLine(Json.Serialize(response));
                Output.Flush();
            }
        }

        internal static void EmitEvent(string eventName, Dictionary<string, object> payload)
        {
            Dictionary<string, object> evt = new Dictionary<string, object>();
            evt["event"] = eventName;
            if (payload != null) evt["payload"] = payload;
            evt["timestamp"] = UnixMilliseconds();
            lock (OutputLock)
            {
                Output.WriteLine(Json.Serialize(evt));
                Output.Flush();
            }
        }

        internal static long UnixMilliseconds()
        {
            return (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
        }

        private static void StartParentWatchdog(int pid)
        {
            Thread thread = new Thread(delegate()
            {
                while (true)
                {
                    try
                    {
                        Process.GetProcessById(pid);
                    }
                    catch
                    {
                        Log("parent process exited; shutting down");
                        try { Cleanup(); } catch { }
                        Environment.Exit(0);
                    }
                    Thread.Sleep(500);
                }
            });
            thread.IsBackground = true;
            thread.Start();
        }

        internal static void Log(string message)
        {
            try
            {
                Console.Error.WriteLine("[open-cua-helper] " + message);
                Console.Error.Flush();
            }
            catch { }
        }
    }
}
