import { createRequire } from "node:module";
import path from "node:path";

interface NativeVirtualDesktop {
  getDesktopId(handle: Buffer): string | null;
  moveToDesktop(handle: Buffer, desktopId: string): boolean;
}

const requireNative = createRequire(__filename);

export function loadWindowsVirtualDesktop(
  resourcesPath: string,
  onError: (error: unknown) => void,
): NativeVirtualDesktop | null {
  if (process.platform !== "win32") return null;

  try {
    return requireNative(path.join(resourcesPath, "windows_virtual_desktop.node"));
  } catch (error) {
    onError(error);
    return null;
  }
}
