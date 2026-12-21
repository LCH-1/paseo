import { menuText } from "../../menu-labels.js";
import type { EditorTarget } from "../target.js";

const launchFileManager: EditorTarget["launch"] = async (input, runtime) => {
  if (input.filePath) {
    runtime.revealPath(input.filePath);
    return;
  }
  await runtime.openPath(input.workspacePath);
};

export const finderTarget: EditorTarget = {
  id: "finder",
  async describe(runtime) {
    return {
      id: this.id,
      label: "Finder",
      kind: "file-manager",
      icon: await runtime.loadIcon("finder.png"),
    };
  },
  async isInstalled(runtime) {
    return runtime.platform === "darwin";
  },
  launch: launchFileManager,
};

export const explorerTarget: EditorTarget = {
  id: "explorer",
  async describe() {
    return {
      id: this.id,
      label: menuText("Explorer", "파일 탐색기"),
      kind: "file-manager",
      icon: { kind: "symbol", name: "folder" },
    };
  },
  async isInstalled(runtime) {
    return runtime.platform === "win32";
  },
  launch: launchFileManager,
};

export const fileManagerTarget: EditorTarget = {
  id: "file-manager",
  async describe() {
    return {
      id: this.id,
      label: menuText("Files", "파일 관리자"),
      kind: "file-manager",
      icon: { kind: "symbol", name: "folder" },
    };
  },
  async isInstalled(runtime) {
    return runtime.platform !== "darwin" && runtime.platform !== "win32";
  },
  launch: launchFileManager,
};
