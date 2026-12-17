import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const binDir = path.join(root, "bin");
fs.mkdirSync(binDir, { recursive: true });

if (process.platform === "win32") {
  const csc = "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe";
  if (!fs.existsSync(csc)) {
    throw new Error(`.NET Framework csc.exe not found at ${csc}`);
  }
  const outExe = path.join(binDir, "skydive-win.exe");
  const src = path.join(root, "native", "skydive-win.cs");
  execFileSync(
    csc,
    ["/nologo", "/optimize+", "/target:exe", `/out:${outExe}`, "/r:System.Drawing.dll", "/r:System.Web.Extensions.dll", src],
    { stdio: "inherit" },
  );
  console.log(`Built ${outExe}`);
} else if (process.platform === "darwin") {
  const outBin = path.join(binDir, "riprod-mac");
  const src = path.join(root, "native", "riprod-mac.swift");
  execFileSync(
    "swiftc",
    ["-O", "-framework", "AppKit", "-framework", "CoreGraphics", "-o", outBin, src],
    { stdio: "inherit" },
  );
  fs.chmodSync(outBin, 0o755);
  console.log(`Built ${outBin}`);
} else {
  console.warn(`Native desktop daemon currently supports Windows and macOS (detected ${process.platform}); skipping native build.`);
}
