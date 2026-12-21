import { resolveFilePreviewReadTarget } from "@/file-explorer/preview-target";
import { buildAbsoluteExplorerPath } from "@/utils/explorer-paths";
import { resolveWorkspaceFilePaths } from "@/workspace/file-open";

export type WorkspaceFileKind = "file" | "directory";

export type WorkspaceFileActionId =
  | "open-folder"
  | "reveal-in-files"
  | "reveal-in-file-manager"
  | "open-in-default-app"
  | "download"
  | "copy-path"
  | "copy-relative-path";

export interface WorkspaceFileAction {
  id: WorkspaceFileActionId;
  run: () => void;
}

export type WorkspaceFileActionFailure =
  | "copy"
  | "revealInFileManager"
  | "openInDefaultApp"
  | "outsideWorkspace"
  | "notFoundInFiles";

/** Everything the actions need from the surrounding app. */
export interface WorkspaceFileCommandsHost {
  workspaceRoot: string;
  /** Null when this client cannot reach the host's file manager. */
  fileManager: {
    name: string;
    reveal: (absolutePath: string, kind?: WorkspaceFileKind) => Promise<void>;
  } | null;
  /** Null when this client cannot open files in the host's applications. */
  defaultApp: ((absolutePath: string) => Promise<void>) | null;
  writeClipboard: (text: string) => Promise<void>;
  notifyCopied: (what: "path" | "relativePath") => void;
  notifyFailure: (failure: WorkspaceFileActionFailure, cause?: unknown) => void;
  download: (input: { cwd: string; path: string; fileName: string; directory?: boolean }) => void;
  /** Resolves false when the entry is no longer in the workspace tree. */
  revealInFiles: (relativePath: string) => Promise<boolean>;
}

export interface WorkspaceFileCommands {
  revealTargetName: string | null;
  /** The actions that apply to one path, in menu order. */
  actionsFor: (path: string, kind: WorkspaceFileKind, surface?: "chat") => WorkspaceFileAction[];
  copyPath: (path: string) => Promise<void>;
  copyRelativePath: (path: string) => Promise<void>;
  revealInFileManager: (path: string, kind?: WorkspaceFileKind) => Promise<void>;
  openInDefaultApp: (path: string) => Promise<void>;
  download: (path: string) => void;
  revealInFiles: (path: string) => Promise<void>;
}

export function createWorkspaceFileCommands(
  host: WorkspaceFileCommandsHost,
): WorkspaceFileCommands {
  const { workspaceRoot } = host;

  // The desktop expands `~` itself; the client does not know the host's home directory.
  const absolutePathOf = (path: string) =>
    path === "~" || path.startsWith("~/")
      ? path
      : buildAbsoluteExplorerPath({ workspaceRoot, entryPath: path });

  const relativePathOf = (path: string) =>
    resolveWorkspaceFilePaths({ path, workspaceRoot })?.relativePath ?? null;

  async function copy(text: string, what: "path" | "relativePath") {
    try {
      await host.writeClipboard(text);
    } catch (cause) {
      host.notifyFailure("copy", cause);
      return;
    }
    host.notifyCopied(what);
  }

  const commands: WorkspaceFileCommands = {
    revealTargetName: host.fileManager?.name ?? null,

    copyPath: (path) => copy(absolutePathOf(path), "path"),

    async copyRelativePath(path) {
      const relativePath = relativePathOf(path);
      if (relativePath) await copy(relativePath, "relativePath");
    },

    async revealInFileManager(path, kind) {
      try {
        await host.fileManager?.reveal(absolutePathOf(path), kind);
      } catch (cause) {
        host.notifyFailure("revealInFileManager", cause);
      }
    },

    async openInDefaultApp(path) {
      try {
        await host.defaultApp?.(absolutePathOf(path));
      } catch (cause) {
        host.notifyFailure("openInDefaultApp", cause);
      }
    },

    download(path) {
      const target = resolveFilePreviewReadTarget({ path, workspaceRoot });
      if (!target) return;
      host.download({ ...target, fileName: path.split(/[\\/]/).pop() || path });
    },

    async revealInFiles(path) {
      const relativePath = relativePathOf(path);
      if (!relativePath) {
        host.notifyFailure("outsideWorkspace");
        return;
      }
      if (!(await host.revealInFiles(relativePath))) {
        host.notifyFailure("notFoundInFiles");
      }
    },

    actionsFor(path, kind, surface) {
      if (surface === "chat") {
        return [
          host.fileManager
            ? { id: "open-folder", run: () => void commands.revealInFileManager(path, kind) }
            : {
                id: "download",
                run: () => {
                  if (kind === "file") return commands.download(path);
                  const cwd = absolutePathOf(path).replace(/[\\/]+$/, "");
                  const name = cwd.split(/[\\/]/).pop();
                  if (
                    !name ||
                    name === "~" ||
                    name === "." ||
                    name === ".." ||
                    /^[a-z]:$/i.test(cwd)
                  ) {
                    host.notifyFailure("outsideWorkspace");
                    return;
                  }
                  host.download({ cwd, path: ".", fileName: name + ".zip", directory: true });
                },
              },
          { id: "copy-path", run: () => void commands.copyPath(path) },
        ];
      }

      const inWorkspace = relativePathOf(path) !== null;
      const isFile = kind === "file";
      const candidates: [WorkspaceFileActionId, boolean, () => unknown][] = [
        ["reveal-in-files", inWorkspace, () => commands.revealInFiles(path)],
        [
          "reveal-in-file-manager",
          host.fileManager !== null,
          () => commands.revealInFileManager(path),
        ],
        [
          "open-in-default-app",
          isFile && host.defaultApp !== null,
          () => commands.openInDefaultApp(path),
        ],
        ["download", isFile, () => commands.download(path)],
        ["copy-path", true, () => commands.copyPath(path)],
        ["copy-relative-path", inWorkspace, () => commands.copyRelativePath(path)],
      ];
      return candidates
        .filter(([, available]) => available)
        .map(([id, , run]) => ({ id, run: () => void run() }));
    },
  };

  return commands;
}
