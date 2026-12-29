import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const desktop = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

export function buildWindowsVirtualDesktop(arch, destination) {
  if (arch !== "x64" && arch !== "arm64")
    throw new Error("Unsupported Windows architecture: " + arch);
  const output = path.join(desktop, ".dev", "virtual-desktop-build", arch);
  mkdirSync(output, { recursive: true });
  for (const file of ["binding.gyp", "virtual-desktop.cc"]) {
    copyFileSync(path.join(desktop, "native", "virtual-desktop", file), path.join(output, file));
  }
  const electronVersion = require("electron/package.json").version;
  execFileSync(
    process.execPath,
    [
      require.resolve("node-gyp/bin/node-gyp.js"),
      "rebuild",
      "--directory=" + output,
      "--target=" + electronVersion,
      "--arch=" + arch,
      "--dist-url=https://electronjs.org/headers",
    ],
    { stdio: "inherit" },
  );
  copyFileSync(path.join(output, "build", "Release", "windows_virtual_desktop.node"), destination);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  buildWindowsVirtualDesktop(process.argv[2], path.resolve(process.argv[3]));
}
