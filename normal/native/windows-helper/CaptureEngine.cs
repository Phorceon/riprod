using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;

namespace OpenCuaHelper
{
    internal sealed class CachedScreenshot
    {
        public string Id;
        public IntPtr Hwnd;
        public bool Desktop;
        public NativeMethods.RECT PhysicalBounds;
        public int LogicalWidth;
        public int LogicalHeight;
        public double ScaleFactor;
        public int Revision;
        public long CapturedAt;
    }

    internal sealed class CaptureEngine
    {
        private readonly WindowDiscovery _windows;
        private readonly Dictionary<string, CachedScreenshot> _screenshots = new Dictionary<string, CachedScreenshot>(StringComparer.Ordinal);
        private readonly Dictionary<long, string> _latestWindowScreenshot = new Dictionary<long, string>();
        private string _latestDesktopScreenshot;
        private int _snapshotRevision;
        private int _captureCounter;
        private readonly int _jpegQuality;

        internal CaptureEngine(WindowDiscovery windows)
        {
            _windows = windows;
            int quality;
            if (!int.TryParse(Environment.GetEnvironmentVariable("OPEN_CUA_JPEG_QUALITY"), out quality) || quality < 20 || quality > 100) quality = 80;
            _jpegQuality = quality;
        }

        internal int SnapshotRevision { get { return _snapshotRevision; } }
        internal int CachedScreenshotCount { get { lock (_screenshots) return _screenshots.Count; } }
        internal int CachedWindowCount { get { lock (_screenshots) return _latestWindowScreenshot.Count; } }
        internal string LastInvalidationReason { get; private set; }

        internal object CaptureWindow(IntPtr hwnd)
        {
            NativeMethods.RECT physical;
            NativeMethods.RECT logical;
            double scale;
            if (!_windows.TryGetWindowGeometry(hwnd, out physical, out logical, out scale))
                throw new HelperException("Window is minimized, invisible, or no longer available", "WINDOW_NOT_CAPTURABLE", true);

            Bitmap bitmap = null;
            try
            {
                bitmap = CaptureWindowBitmap(hwnd, physical);
                string url = "data:image/jpeg;base64," + Convert.ToBase64String(EncodeJpeg(bitmap));
                CachedScreenshot cached = Register(hwnd, false, physical, logical.Width, logical.Height, scale);
                Dictionary<string, object> region = new Dictionary<string, object>
                {
                    { "id", cached.Id },
                    { "zIndex", 0 },
                    { "url", url },
                    { "originX", logical.Left },
                    { "originY", logical.Top },
                    { "width", logical.Width },
                    { "height", logical.Height },
                    { "scaleFactor", scale },
                    { "revision", cached.Revision }
                };
                return new object[] { region };
            }
            finally
            {
                if (bitmap != null) bitmap.Dispose();
            }
        }

        internal object CaptureDesktop()
        {
            NativeMethods.RECT physical = DpiAndCoords.GetVirtualScreenBounds();
            if (physical.Width <= 0 || physical.Height <= 0) throw new HelperException("Virtual desktop has invalid geometry", "CAPTURE_FAILED", true);
            IntPtr foreground = NativeMethods.GetForegroundWindow();
            double scale = foreground == IntPtr.Zero ? 1.0 : DpiAndCoords.GetScaleFactorForWindow(foreground);
            Bitmap bitmap = null;
            try
            {
                bitmap = new Bitmap(physical.Width, physical.Height, PixelFormat.Format24bppRgb);
                using (Graphics graphics = Graphics.FromImage(bitmap))
                {
                    graphics.CopyFromScreen(physical.Left, physical.Top, 0, 0, new Size(physical.Width, physical.Height), CopyPixelOperation.SourceCopy);
                }
                string url = "data:image/jpeg;base64," + Convert.ToBase64String(EncodeJpeg(bitmap));
                int logicalWidth = DpiAndCoords.PhysicalToLogicalDelta(physical.Width, scale);
                int logicalHeight = DpiAndCoords.PhysicalToLogicalDelta(physical.Height, scale);
                CachedScreenshot cached = Register(IntPtr.Zero, true, physical, logicalWidth, logicalHeight, scale);
                return new Dictionary<string, object>
                {
                    { "id", cached.Id },
                    { "url", url },
                    { "width", logicalWidth },
                    { "height", logicalHeight },
                    { "originX", DpiAndCoords.PhysicalToLogicalDelta(physical.Left, scale) },
                    { "originY", DpiAndCoords.PhysicalToLogicalDelta(physical.Top, scale) },
                    { "scaleFactor", scale },
                    { "revision", cached.Revision }
                };
            }
            catch (Exception ex)
            {
                if (ex is HelperException) throw;
                throw new HelperException("Desktop capture failed: " + ex.Message, "CAPTURE_FAILED", true);
            }
            finally
            {
                if (bitmap != null) bitmap.Dispose();
            }
        }

        internal CachedScreenshot GetScreenshot(string id)
        {
            if (string.IsNullOrEmpty(id)) return null;
            lock (_screenshots)
            {
                CachedScreenshot cached;
                return _screenshots.TryGetValue(id, out cached) ? cached : null;
            }
        }

        internal CachedScreenshot LatestForWindow(IntPtr hwnd)
        {
            lock (_screenshots)
            {
                string id;
                if (!_latestWindowScreenshot.TryGetValue(hwnd.ToInt64(), out id)) return null;
                CachedScreenshot cached;
                return _screenshots.TryGetValue(id, out cached) ? cached : null;
            }
        }

        internal CachedScreenshot LatestDesktop()
        {
            lock (_screenshots)
            {
                if (_latestDesktopScreenshot == null) return null;
                CachedScreenshot cached;
                return _screenshots.TryGetValue(_latestDesktopScreenshot, out cached) ? cached : null;
            }
        }

        internal void EndTurn()
        {
            lock (_screenshots)
            {
                _snapshotRevision++;
                LastInvalidationReason = null;
                _screenshots.Clear();
                _latestWindowScreenshot.Clear();
                _latestDesktopScreenshot = null;
            }
        }

        internal void NoteObservedWindow(IntPtr hwnd)
        {
        }

        private CachedScreenshot Register(IntPtr hwnd, bool desktop, NativeMethods.RECT physical, int logicalWidth, int logicalHeight, double scale)
        {
            lock (_screenshots)
            {
                _snapshotRevision++;
                _captureCounter++;
                CachedScreenshot cached = new CachedScreenshot();
                cached.Id = (desktop ? "desktop-" : "screenshot-") + _snapshotRevision + "-" + _captureCounter;
                cached.Hwnd = hwnd;
                cached.Desktop = desktop;
                cached.PhysicalBounds = physical;
                cached.LogicalWidth = logicalWidth;
                cached.LogicalHeight = logicalHeight;
                cached.ScaleFactor = scale <= 0 ? 1.0 : scale;
                cached.Revision = _snapshotRevision;
                cached.CapturedAt = Program.UnixMilliseconds();
                _screenshots[cached.Id] = cached;
                if (desktop) _latestDesktopScreenshot = cached.Id;
                else _latestWindowScreenshot[hwnd.ToInt64()] = cached.Id;
                PruneCache();
                return cached;
            }
        }

        private void PruneCache()
        {
            if (_screenshots.Count <= 24) return;
            List<CachedScreenshot> values = new List<CachedScreenshot>(_screenshots.Values);
            values.Sort(delegate(CachedScreenshot a, CachedScreenshot b) { return a.Revision.CompareTo(b.Revision); });
            int removeCount = _screenshots.Count - 24;
            for (int i = 0; i < removeCount; i++) _screenshots.Remove(values[i].Id);
        }

        private Bitmap CaptureWindowBitmap(IntPtr hwnd, NativeMethods.RECT physical)
        {
            Bitmap bitmap = new Bitmap(physical.Width, physical.Height, PixelFormat.Format24bppRgb);
            bool printed = false;
            try
            {
                using (Graphics graphics = Graphics.FromImage(bitmap))
                {
                    IntPtr hdc = graphics.GetHdc();
                    try { printed = NativeMethods.PrintWindow(hwnd, hdc, NativeMethods.PW_RENDERFULLCONTENT); }
                    finally { graphics.ReleaseHdc(hdc); }
                }
            }
            catch
            {
                printed = false;
            }

            if (!printed || LooksBlank(bitmap))
            {
                using (Graphics graphics = Graphics.FromImage(bitmap))
                {
                    graphics.CopyFromScreen(physical.Left, physical.Top, 0, 0, new Size(physical.Width, physical.Height), CopyPixelOperation.SourceCopy);
                }
            }
            return bitmap;
        }

        private static bool LooksBlank(Bitmap bitmap)
        {
            int samplesX = Math.Min(12, bitmap.Width);
            int samplesY = Math.Min(12, bitmap.Height);
            int colored = 0;
            int total = 0;
            for (int yi = 0; yi < samplesY; yi++)
            {
                int y = Math.Min(bitmap.Height - 1, yi * Math.Max(1, bitmap.Height / samplesY));
                for (int xi = 0; xi < samplesX; xi++)
                {
                    int x = Math.Min(bitmap.Width - 1, xi * Math.Max(1, bitmap.Width / samplesX));
                    Color c = bitmap.GetPixel(x, y);
                    total++;
                    if (c.R > 8 || c.G > 8 || c.B > 8) colored++;
                }
            }
            return total > 0 && colored == 0;
        }

        private byte[] EncodeJpeg(Bitmap bitmap)
        {
            ImageCodecInfo encoder = GetJpegEncoder();
            if (encoder == null) throw new HelperException("JPEG encoder is unavailable", "CAPTURE_FAILED");
            using (MemoryStream memory = new MemoryStream())
            {
                using (EncoderParameters parameters = new EncoderParameters(1))
                {
                    parameters.Param[0] = new EncoderParameter(Encoder.Quality, (long)_jpegQuality);
                    bitmap.Save(memory, encoder, parameters);
                }
                return memory.ToArray();
            }
        }

        private static ImageCodecInfo GetJpegEncoder()
        {
            ImageCodecInfo[] codecs = ImageCodecInfo.GetImageEncoders();
            foreach (ImageCodecInfo codec in codecs)
                if (codec.MimeType == "image/jpeg") return codec;
            return null;
        }
    }
}
