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
  const baseArgs = ["-O", "-framework", "AppKit", "-framework", "CoreGraphics", "-o", outBin, src];
  const trySwiftc = (extraArgs) => {
    try {
      execFileSync("swiftc", [...extraArgs, ...baseArgs], { stdio: "pipe" });
      return true;
    } catch {
      return false;
    }
  };
  let built = trySwiftc([]);
  if (!built) {
    // Fallback across installed CommandLineTools / Xcode SDKs when default SDK version mismatches swiftc
    const sdkDirs = ["/Library/Developer/CommandLineTools/SDKs"];
    const candidates = [];
    for (const dir of sdkDirs) {
      if (!fs.existsSync(dir)) continue;
      for (const entry of fs.readdirSync(dir)) {
        if (/^MacOSX\d+.*\.sdk$/.test(entry)) {
          candidates.push(path.join(dir, entry));
        }
      }
    }
    candidates.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const sdk of candidates) {
      if (trySwiftc(["-sdk", sdk])) {
        console.log(`Built ${outBin} (using ${path.basename(sdk)})`);
        built = true;
        break;
      }
    }
  } else {
    console.log(`Built ${outBin}`);
  }
  if (!built) {
    execFileSync("swiftc", baseArgs, { stdio: "inherit" });
  }
  fs.chmodSync(outBin, 0o755);
} else {
  console.warn(`Native desktop daemon currently supports Windows and macOS (detected ${process.platform}); skipping native build.`);
}
