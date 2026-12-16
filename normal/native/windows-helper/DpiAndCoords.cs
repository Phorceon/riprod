using System;

namespace OpenCuaHelper
{
    internal static class DpiAndCoords
    {
        internal static string Awareness = "unaware";
        private static bool _initialized;

        internal static void Initialize()
        {
            if (_initialized) return;
            _initialized = true;
            try
            {
                if (NativeMethods.SetProcessDpiAwarenessContext(new IntPtr(-4)) != IntPtr.Zero)
                {
                    Awareness = "per-monitor-v2";
                    return;
                }
            }
            catch { }
            try
            {
                if (NativeMethods.SetProcessDPIAware()) Awareness = "system";
            }
            catch { }
        }

        internal static uint GetDpiForWindowSafe(IntPtr hwnd)
        {
            try
            {
                uint dpi = NativeMethods.GetDpiForWindow(hwnd);
                if (dpi >= 96 && dpi < 1000) return dpi;
            }
            catch { }
            return 96;
        }

        internal static double GetScaleFactorForWindow(IntPtr hwnd)
        {
            return GetDpiForWindowSafe(hwnd) / 96.0;
        }

        internal static NativeMethods.RECT GetVirtualScreenBounds()
        {
            NativeMethods.RECT rect;
            rect.Left = NativeMethods.GetSystemMetrics(NativeMethods.SM_XVIRTUALSCREEN);
            rect.Top = NativeMethods.GetSystemMetrics(NativeMethods.SM_YVIRTUALSCREEN);
            rect.Right = rect.Left + NativeMethods.GetSystemMetrics(NativeMethods.SM_CXVIRTUALSCREEN);
            rect.Bottom = rect.Top + NativeMethods.GetSystemMetrics(NativeMethods.SM_CYVIRTUALSCREEN);
            return rect;
        }

        internal static bool GetMonitorInfo(IntPtr hwnd, out NativeMethods.MONITORINFO info)
        {
            info = new NativeMethods.MONITORINFO();
            info.Size = System.Runtime.InteropServices.Marshal.SizeOf(typeof(NativeMethods.MONITORINFO));
            IntPtr monitor = NativeMethods.MonitorFromWindow(hwnd, NativeMethods.MONITOR_DEFAULTTONEAREST);
            return monitor != IntPtr.Zero && NativeMethods.GetMonitorInfoW(monitor, ref info);
        }

        internal static NativeMethods.RECT GetWindowPhysicalRect(IntPtr hwnd)
        {
            NativeMethods.RECT rect;
            int hr = NativeMethods.DwmGetWindowAttribute(hwnd, NativeMethods.DWMWA_EXTENDED_FRAME_BOUNDS, out rect, System.Runtime.InteropServices.Marshal.SizeOf(typeof(NativeMethods.RECT)));
            if (hr == 0 && rect.Width > 0 && rect.Height > 0) return rect;
            if (!NativeMethods.GetWindowRect(hwnd, out rect)) throw new HelperException("Unable to read window bounds", "WINDOW_GONE", true);
            return rect;
        }

        internal static NativeMethods.RECT PhysicalToLogical(NativeMethods.RECT physical, double scale)
        {
            NativeMethods.RECT logical;
            logical.Left = RoundDiv(physical.Left, scale);
            logical.Top = RoundDiv(physical.Top, scale);
            logical.Right = RoundDiv(physical.Right, scale);
            logical.Bottom = RoundDiv(physical.Bottom, scale);
            return logical;
        }

        internal static int LogicalToPhysicalDelta(int logical, double scale)
        {
            return (int)Math.Round(logical * scale, MidpointRounding.AwayFromZero);
        }

        internal static int PhysicalToLogicalDelta(int physical, double scale)
        {
            return (int)Math.Round(physical / scale, MidpointRounding.AwayFromZero);
        }

        internal static void LogicalPointToPhysical(double logicalX, double logicalY, int physicalOriginX, int physicalOriginY, double scale, out int physicalX, out int physicalY)
        {
            physicalX = physicalOriginX + (int)Math.Round(logicalX * scale, MidpointRounding.AwayFromZero);
            physicalY = physicalOriginY + (int)Math.Round(logicalY * scale, MidpointRounding.AwayFromZero);
        }

        internal static void PhysicalToNormalizedVirtual(int physicalX, int physicalY, out int normalizedX, out int normalizedY)
        {
            NativeMethods.RECT virtualScreen = GetVirtualScreenBounds();
            double xRatio = virtualScreen.Width <= 1 ? 0 : (double)(physicalX - virtualScreen.Left) / (double)(virtualScreen.Width - 1);
            double yRatio = virtualScreen.Height <= 1 ? 0 : (double)(physicalY - virtualScreen.Top) / (double)(virtualScreen.Height - 1);
            normalizedX = Clamp((int)Math.Round(xRatio * 65535.0, MidpointRounding.AwayFromZero), 0, 65535);
            normalizedY = Clamp((int)Math.Round(yRatio * 65535.0, MidpointRounding.AwayFromZero), 0, 65535);
        }

        internal static int Clamp(int value, int min, int max)
        {
            if (value < min) return min;
            if (value > max) return max;
            return value;
        }

        private static int RoundDiv(int value, double divisor)
        {
            if (divisor <= 0) return value;
            return (int)Math.Round(value / divisor, MidpointRounding.AwayFromZero);
        }
    }
}
