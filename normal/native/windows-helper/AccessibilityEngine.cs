using System;
using System.Collections.Generic;
using System.Text;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Automation.Text;

namespace OpenCuaHelper
{
    internal sealed class CachedElement
    {
        public int Index;
        public IntPtr Hwnd;
        public int Revision;
        public AutomationElement Element;
        public int[] RuntimeId;
        public string Line;
    }

    internal sealed class AccessibilityEngine
    {
        private const int MaxDepth = 12;
        private const int MaxNodes = 400;
        private const int MaxDocumentText = 4000;

        private readonly object _sync = new object();
        private readonly Dictionary<int, CachedElement> _elements = new Dictionary<int, CachedElement>();
        private readonly Dictionary<long, string> _previousTrees = new Dictionary<long, string>();
        private int _accessibilityRevision;
        private IntPtr _cachedHwnd = IntPtr.Zero;
        private int _cachedRevision;

        internal int AccessibilityRevision { get { lock (_sync) return _accessibilityRevision; } }

        internal object Capture(IntPtr hwnd, Dictionary<string, object> parameters)
        {
            AutomationElement root;
            try
            {
                root = AutomationElement.FromHandle(hwnd);
            }
            catch (Exception ex)
            {
                throw new HelperException("UI Automation root unavailable: " + ex.Message, "UIA_UNAVAILABLE", true);
            }
            if (root == null) throw new HelperException("UI Automation root unavailable", "UIA_UNAVAILABLE", true);

            CaptureContext context = new CaptureContext();
            context.Hwnd = hwnd;
            StringBuilder tree = new StringBuilder();
            CacheRequest cacheRequest = new CacheRequest();
            cacheRequest.Add(AutomationElement.NameProperty);
            cacheRequest.Add(AutomationElement.ControlTypeProperty);
            cacheRequest.Add(AutomationElement.AutomationIdProperty);
            cacheRequest.Add(AutomationElement.BoundingRectangleProperty);
            cacheRequest.Add(AutomationElement.IsEnabledProperty);
            cacheRequest.Add(AutomationElement.IsKeyboardFocusableProperty);
            cacheRequest.Add(AutomationElement.HasKeyboardFocusProperty);
            cacheRequest.Add(AutomationElement.IsOffscreenProperty);

            int revision;
            using (cacheRequest.Activate())
            {
                lock (_sync)
                {
                    revision = ++_accessibilityRevision;
                    _elements.Clear();
                    _cachedHwnd = hwnd;
                    _cachedRevision = revision;
                }
                try
                {
                    AppendElement(root, 0, tree, context, true);
                }
                catch (Exception ex)
                {
                    throw new HelperException("UI Automation traversal failed: " + ex.Message, "UIA_TRAVERSAL_FAILED", true);
                }
            }

            if (context.Truncated)
            {
                tree.AppendLine();
                tree.Append("[truncated: at least ").Append(context.TruncatedChildren).Append(" direct children omitted]");
            }

            string fullTree = tree.ToString().TrimEnd();
            bool disableDiff = WireUtil.BoolValue(WireUtil.Get(parameters, "disable_diff", WireUtil.Get(parameters, "disableDiff")), false);
            bool requestedDiff = WireUtil.BoolValue(WireUtil.Get(parameters, "diff", WireUtil.Get(parameters, "enable_diff", WireUtil.Get(parameters, "enableDiff"))), false);
            bool diffed = false;
            string renderedTree = fullTree;
            lock (_sync)
            {
                string previous;
                if (requestedDiff && !disableDiff && _previousTrees.TryGetValue(hwnd.ToInt64(), out previous) && previous != fullTree)
                {
                    renderedTree = BuildSimpleDiff(previous, fullTree);
                    diffed = true;
                }
                _previousTrees[hwnd.ToInt64()] = fullTree;
            }

            ExtractFacets(root, context);

            Dictionary<string, object> result = new Dictionary<string, object>
            {
                { "tree", renderedTree },
                { "revision", revision },
                { "element_count", context.NodeCount },
                { "diffed", diffed }
            };
            if (!string.IsNullOrEmpty(context.FocusedElement)) result["focused_element"] = context.FocusedElement;
            if (!string.IsNullOrEmpty(context.SelectedText)) result["selected_text"] = context.SelectedText;
            if (context.SelectedElements.Count > 0) result["selected_elements"] = context.SelectedElements.ToArray();
            if (!string.IsNullOrEmpty(context.DocumentText)) result["document_text"] = context.DocumentText;
            return result;
        }

        internal object ClickElement(Dictionary<string, object> parameters)
        {
            CachedElement cached = ResolveElement(parameters);
            string button = WireUtil.StringValue(WireUtil.Get(parameters, "mouse_button", WireUtil.Get(parameters, "mouseButton")), "left").ToLowerInvariant();
            int clickCount = WireUtil.Int32Value(WireUtil.Get(parameters, "click_count", WireUtil.Get(parameters, "clickCount")), 1);
            if (clickCount <= 0) throw new HelperException("click_count must be positive", "INVALID_PARAMS");
            if (button == "right" && clickCount > 1) throw new HelperException("Right double-click is not supported", "INVALID_PARAMS");

            if (button == "left" && clickCount == 1)
            {
                object pattern;
                if (cached.Element.TryGetCurrentPattern(InvokePattern.Pattern, out pattern))
                {
                    ((InvokePattern)pattern).Invoke();
                    return ActionResult("invoked", cached.Index);
                }
                if (cached.Element.TryGetCurrentPattern(TogglePattern.Pattern, out pattern))
                {
                    ((TogglePattern)pattern).Toggle();
                    return ActionResult("toggled", cached.Index);
                }
                if (cached.Element.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pattern))
                {
                    ((SelectionItemPattern)pattern).Select();
                    return ActionResult("selected", cached.Index);
                }
            }

            Rect rect = cached.Element.Current.BoundingRectangle;
            if (rect.IsEmpty || rect.Width <= 0 || rect.Height <= 0) throw new HelperException("Element has no clickable bounding rectangle", "ELEMENT_NOT_CLICKABLE", true);
            int x = (int)Math.Round(rect.Left + rect.Width / 2.0);
            int y = (int)Math.Round(rect.Top + rect.Height / 2.0);
            Program.Windows.ActivateWindowHandle(cached.Hwnd);
            InputEngine.ValidateHitTarget(cached.Hwnd, x, y);
            Program.Input.ClickPhysicalPoint(x, y, button, clickCount, cached.Hwnd);
            return ActionResult("clicked", cached.Index);
        }

        internal object SetValue(Dictionary<string, object> parameters)
        {
            CachedElement cached = ResolveElement(parameters);
            object rawValue = WireUtil.Get(parameters, "value");
            if (rawValue == null) throw new HelperException("set_value requires value", "INVALID_PARAMS");
            object pattern;
            if (cached.Element.TryGetCurrentPattern(ValuePattern.Pattern, out pattern))
            {
                ((ValuePattern)pattern).SetValue(WireUtil.StringValue(rawValue, ""));
                return ActionResult("value_set", cached.Index);
            }
            if (cached.Element.TryGetCurrentPattern(RangeValuePattern.Pattern, out pattern))
            {
                ((RangeValuePattern)pattern).SetValue(WireUtil.DoubleValue(rawValue, 0));
                return ActionResult("range_value_set", cached.Index);
            }
            throw new HelperException("Element does not support ValuePattern or RangeValuePattern", "UNSUPPORTED_ELEMENT_ACTION");
        }

        internal object ScrollElement(Dictionary<string, object> parameters)
        {
            CachedElement cached = ResolveElement(parameters);
            string direction = WireUtil.StringValue(WireUtil.Get(parameters, "direction"), "down").ToLowerInvariant();
            int pages = WireUtil.Int32Value(WireUtil.Get(parameters, "pages"), 1);
            if (pages <= 0) pages = 1;
            if (pages > 10) pages = 10;
            object pattern;
            if (!cached.Element.TryGetCurrentPattern(ScrollPattern.Pattern, out pattern))
                throw new HelperException("Element does not support ScrollPattern", "UNSUPPORTED_ELEMENT_ACTION");
            ScrollPattern scroll = (ScrollPattern)pattern;
            ScrollAmount horizontal = ScrollAmount.NoAmount;
            ScrollAmount vertical = ScrollAmount.NoAmount;
            if (direction == "up") vertical = ScrollAmount.LargeDecrement;
            else if (direction == "down") vertical = ScrollAmount.LargeIncrement;
            else if (direction == "left") horizontal = ScrollAmount.LargeDecrement;
            else if (direction == "right") horizontal = ScrollAmount.LargeIncrement;
            else throw new HelperException("direction must be up, down, left, or right", "INVALID_PARAMS");
            for (int i = 0; i < pages; i++) scroll.Scroll(horizontal, vertical);
            return ActionResult("scrolled", cached.Index);
        }

        internal object PerformSecondaryAction(Dictionary<string, object> parameters)
        {
            CachedElement cached = ResolveElement(parameters);
            string action = WireUtil.StringValue(WireUtil.Get(parameters, "action"));
            if (string.IsNullOrWhiteSpace(action)) throw new HelperException("perform_secondary_action requires action", "INVALID_PARAMS");
            string normalized = action.Trim().ToLowerInvariant();
            object pattern;
            if (normalized == "expand")
            {
                if (cached.Element.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out pattern))
                {
                    ((ExpandCollapsePattern)pattern).Expand();
                    return ActionResult("expanded", cached.Index);
                }
            }
            else if (normalized == "collapse")
            {
                if (cached.Element.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out pattern))
                {
                    ((ExpandCollapsePattern)pattern).Collapse();
                    return ActionResult("collapsed", cached.Index);
                }
            }
            else if (normalized.StartsWith("scroll "))
            {
                Dictionary<string, object> scrollParams = new Dictionary<string, object>(parameters);
                scrollParams["direction"] = normalized.Substring("scroll ".Length);
                return ScrollElement(scrollParams);
            }
            else if (normalized == "raise")
            {
                Program.Windows.ActivateWindowHandle(cached.Hwnd);
                return ActionResult("raised", cached.Index);
            }
            throw new HelperException("Unsupported secondary action: " + action, "UNSUPPORTED_ELEMENT_ACTION");
        }

        private CachedElement ResolveElement(Dictionary<string, object> parameters)
        {
            IntPtr hwnd = Program.Windows.ResolveWindowHandle(parameters);
            int index = WireUtil.ElementIndex(parameters);
            lock (_sync)
            {
                CachedElement cached;
                if (!_elements.TryGetValue(index, out cached) || cached.Hwnd != hwnd || cached.Revision != _cachedRevision)
                    throw new HelperException("element_index is stale or unknown; capture fresh window state first", "STALE_REFERENCE", true);
                if (!NativeMethods.IsWindow(cached.Hwnd)) throw new HelperException("Target window is gone", "WINDOW_GONE", true);
                return cached;
            }
        }

        private static Dictionary<string, object> ActionResult(string action, int index)
        {
            return new Dictionary<string, object>
            {
                { "ok", true },
                { "action", action },
                { "element_index", index }
            };
        }

        private void AppendElement(AutomationElement element, int depth, StringBuilder tree, CaptureContext context, bool isRoot)
        {
            if (element == null || context.NodeCount >= MaxNodes || depth > MaxDepth)
            {
                if (element != null) context.Truncated = true;
                return;
            }

            AutomationElement.AutomationElementInformation current = element.Current;
            bool offscreen = current.IsOffscreen;
            if (offscreen && !isRoot) return;

            ControlType controlType = current.ControlType;
            string name = current.Name ?? "";
            bool trivialContainer = IsTrivialContainer(controlType, name);
            bool includeLine = isRoot || !trivialContainer;
            bool hasText = includeLine && (name.Length > 0 || controlType != ControlType.Text);
            if (!hasText) includeLine = false;

            ExtractTextAndSelection(element, context, null);
            int thisIndex = 0;
            string line = null;
            if (includeLine)
            {
                context.NodeCount++;
                thisIndex = context.NodeCount;
                line = FormatLine(thisIndex, element, current, controlType, name);
                tree.Append(' ', depth * 2).Append(line).Append('\n');
                CachedElement cached = new CachedElement();
                cached.Index = thisIndex;
                cached.Hwnd = context.Hwnd;
                cached.Revision = _accessibilityRevision;
                cached.Element = element;
                cached.RuntimeId = SafeRuntimeId(element);
                cached.Line = line;
                lock (_sync)
                {
                    if (!_elements.ContainsKey(thisIndex)) _elements[thisIndex] = cached;
                }
                context.ElementsByRuntime[RuntimeKey(cached.RuntimeId)] = cached;
            }

            AutomationElement child = TreeWalker.ControlViewWalker.GetFirstChild(element);
            int childCount = 0;
            while (child != null)
            {
                if (context.NodeCount >= MaxNodes)
                {
                    context.Truncated = true;
                    context.TruncatedChildren += CountRemainingSiblings(child);
                    break;
                }
                childCount++;
                AppendElement(child, depth + (includeLine ? 1 : 0), tree, context, false);
                child = TreeWalker.ControlViewWalker.GetNextSibling(child);
            }
        }

        private static bool IsTrivialContainer(ControlType controlType, string name)
        {
            return name.Length == 0 && (controlType == ControlType.Group || controlType == ControlType.Pane || controlType == ControlType.Custom);
        }

        private static string FormatLine(int index, AutomationElement element, AutomationElement.AutomationElementInformation current, ControlType controlType, string name)
        {
            string type = controlType.ProgrammaticName;
            int dot = type.LastIndexOf('.');
            if (dot >= 0 && dot + 1 < type.Length) type = type.Substring(dot + 1);
            StringBuilder line = new StringBuilder();
            line.Append('[').Append(index).Append("] ").Append(type);
            if (!string.IsNullOrEmpty(name)) line.Append(" \"").Append(Escape(name)).Append('"');

            List<string> states = new List<string>();
            states.Add(current.IsEnabled ? "enabled" : "disabled");
            if (current.IsKeyboardFocusable) states.Add("focusable");
            if (current.HasKeyboardFocus) states.Add("focused");
            if (!string.IsNullOrEmpty(current.AutomationId)) states.Add("id=" + current.AutomationId);
            line.Append(" (").Append(string.Join(", ", states.ToArray())).Append(')');

            List<string> actions = new List<string>();
            object pattern;
            if (element.TryGetCurrentPattern(InvokePattern.Pattern, out pattern)) actions.Add("invokable");
            if (element.TryGetCurrentPattern(TogglePattern.Pattern, out pattern)) actions.Add("toggleable");
            if (element.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pattern)) actions.Add("selectable");
            if (element.TryGetCurrentPattern(ValuePattern.Pattern, out pattern)) actions.Add("settable");
            if (element.TryGetCurrentPattern(RangeValuePattern.Pattern, out pattern)) actions.Add("range-settable");
            if (element.TryGetCurrentPattern(ScrollPattern.Pattern, out pattern)) actions.Add("scrollable");
            if (element.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out pattern))
            {
                ExpandCollapsePattern expand = (ExpandCollapsePattern)pattern;
                actions.Add(expand.Current.ExpandCollapseState == ExpandCollapseState.Expanded ? "collapsible" : "expandable");
            }
            actions.Add("Raise");
            if (actions.Count > 0) line.Append(" [").Append(string.Join(", ", actions.ToArray())).Append(']');
            return line.ToString();
        }

        private static void ExtractTextAndSelection(AutomationElement element, CaptureContext context, string line)
        {
            object pattern;
            if (element.TryGetCurrentPattern(TextPattern.Pattern, out pattern))
            {
                TextPattern text = (TextPattern)pattern;
                try
                {
                    if (string.IsNullOrEmpty(context.SelectedText))
                    {
                        TextPatternRange[] selection = text.GetSelection();
                        if (selection != null && selection.Length > 0)
                        {
                            string selected = selection[0].GetText(MaxDocumentText);
                            if (!string.IsNullOrEmpty(selected)) context.SelectedText = selected;
                        }
                    }
                    if (string.IsNullOrEmpty(context.DocumentText))
                    {
                        string document = text.DocumentRange.GetText(MaxDocumentText);
                        if (!string.IsNullOrWhiteSpace(document)) context.DocumentText = document;
                    }
                }
                catch { }
            }
            if (element.TryGetCurrentPattern(SelectionPattern.Pattern, out pattern))
            {
                try
                {
                    AutomationElement[] selected = ((SelectionPattern)pattern).Current.GetSelection();
                    if (selected != null)
                    {
                        foreach (AutomationElement item in selected)
                        {
                            if (context.SelectedElements.Count < 20) context.SelectedElements.Add(CompactElementText(item));
                        }
                    }
                }
                catch { }
            }
        }

        private void ExtractFacets(AutomationElement root, CaptureContext context)
        {
            try
            {
                AutomationElement focused = AutomationElement.FocusedElement;
                if (focused != null)
                {
                    string key = RuntimeKey(SafeRuntimeId(focused));
                    CachedElement cached;
                    if (context.ElementsByRuntime.TryGetValue(key, out cached)) context.FocusedElement = cached.Line;
                    else context.FocusedElement = CompactElementText(focused);
                }
            }
            catch { }
        }

        private static string CompactElementText(AutomationElement element)
        {
            try
            {
                AutomationElement.AutomationElementInformation current = element.Current;
                string type = current.ControlType.ProgrammaticName;
                int dot = type.LastIndexOf('.');
                if (dot >= 0 && dot + 1 < type.Length) type = type.Substring(dot + 1);
                return type + (string.IsNullOrEmpty(current.Name) ? "" : " \"" + Escape(current.Name) + "\"");
            }
            catch
            {
                return "element";
            }
        }

        private static int CountRemainingSiblings(AutomationElement first)
        {
            int count = 0;
            AutomationElement current = first;
            while (current != null && count < 1000)
            {
                count++;
                current = TreeWalker.ControlViewWalker.GetNextSibling(current);
            }
            return count;
        }

        private static int[] SafeRuntimeId(AutomationElement element)
        {
            try { return element.GetRuntimeId(); }
            catch { return new int[0]; }
        }

        private static string RuntimeKey(int[] runtimeId)
        {
            if (runtimeId == null || runtimeId.Length == 0) return "";
            StringBuilder key = new StringBuilder();
            foreach (int part in runtimeId) key.Append(part).Append('.');
            return key.ToString();
        }

        private static string BuildSimpleDiff(string previous, string current)
        {
            string[] oldLines = previous.Split(new char[] { '\n' }, StringSplitOptions.None);
            string[] newLines = current.Split(new char[] { '\n' }, StringSplitOptions.None);
            HashSet<string> oldSet = new HashSet<string>(oldLines);
            HashSet<string> newSet = new HashSet<string>(newLines);
            StringBuilder diff = new StringBuilder();
            foreach (string line in newLines)
                if (!oldSet.Contains(line)) diff.Append("+ ").AppendLine(line);
            foreach (string line in oldLines)
                if (!newSet.Contains(line)) diff.Append("- ").AppendLine(line);
            if (diff.Length == 0) return current;
            return diff.ToString().TrimEnd();
        }

        private static string Escape(string value)
        {
            return value.Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\r", " ").Replace("\n", " ");
        }

        private sealed class CaptureContext
        {
            public IntPtr Hwnd;
            public int NodeCount;
            public bool Truncated;
            public int TruncatedChildren;
            public string FocusedElement;
            public string SelectedText;
            public string DocumentText;
            public List<string> SelectedElements = new List<string>();
            public Dictionary<string, CachedElement> ElementsByRuntime = new Dictionary<string, CachedElement>(StringComparer.Ordinal);
        }
    }
}
