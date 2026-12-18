import { PendingOpenProjectStore } from "../pending-open-project-store.js";

export interface OwnedDesktopWindow<TNavigationTarget> {
  webContentsId: number;
  isDestroyed(): boolean;
  isVisible(): boolean;
  isMinimized(): boolean;
  restore(): void;
  show(): void;
  focus(): void;
  sendNavigation(target: TNavigationTarget): void;
}

interface DesktopWindowOwnerPort<TNavigationTarget> {
  create(input: {
    initialRoute: string | null;
    restoreWindowState: boolean;
    sourceWindowId?: number;
    onCreated(webContentsId: number): void;
    onClosed(webContentsId: number): void;
  }): Promise<OwnedDesktopWindow<TNavigationTarget>>;
  windows(): OwnedDesktopWindow<TNavigationTarget>[];
  focusedWindow(): OwnedDesktopWindow<TNavigationTarget> | null;
  findProjectWindow?(target: TNavigationTarget): Promise<{
    window: OwnedDesktopWindow<TNavigationTarget>;
    target: TNavigationTarget;
  } | null>;
  navigationRoute(target: TNavigationTarget): string;
  deliverNavigation(webContentsId: number, target: TNavigationTarget): TNavigationTarget | null;
}

export interface DesktopWindowOwner<TNavigationTarget> {
  openPrimary(input?: {
    initialRoute?: string | null;
    pendingProjectPath?: string | null;
  }): Promise<void>;
  openAdditional(input?: {
    pendingProjectPath?: string | null;
    sourceWindowId?: number;
  }): Promise<void>;
  openOrFocusNavigation(
    target: TNavigationTarget,
    options?: { preferredWindow?: OwnedDesktopWindow<TNavigationTarget> | null },
  ): Promise<void>;
  restoreWhenActivated(): Promise<void>;
  takePendingProject(webContentsId: number): string | null;
}

export function createDesktopWindowOwner<TNavigationTarget>(
  port: DesktopWindowOwnerPort<TNavigationTarget>,
): DesktopWindowOwner<TNavigationTarget> {
  const pendingProjects = new PendingOpenProjectStore();
  let navigationWindowCreation: Promise<void> | null = null;

  const open = async (input: {
    initialRoute: string | null;
    pendingProjectPath: string | null;
    restoreWindowState: boolean;
    sourceWindowId?: number;
  }): Promise<void> => {
    await port.create({
      initialRoute: input.initialRoute,
      restoreWindowState: input.restoreWindowState,
      sourceWindowId: input.sourceWindowId,
      onCreated: (webContentsId) => pendingProjects.set(webContentsId, input.pendingProjectPath),
      onClosed: (webContentsId) => pendingProjects.delete(webContentsId),
    });
  };

  const owner: DesktopWindowOwner<TNavigationTarget> = {
    openPrimary: (input = {}) =>
      open({
        initialRoute: input.initialRoute ?? null,
        pendingProjectPath: input.pendingProjectPath ?? null,
        restoreWindowState: true,
      }),
    openAdditional: (input = {}) =>
      open({
        initialRoute: null,
        pendingProjectPath: input.pendingProjectPath ?? null,
        restoreWindowState: false,
        sourceWindowId: input.sourceWindowId,
      }),
    async openOrFocusNavigation(target, options) {
      const preferred = options?.preferredWindow;
      const project =
        preferred && !preferred.isDestroyed() ? null : await port.findProjectWindow?.(target);
      const windows = port.windows();
      const window =
        (preferred && !preferred.isDestroyed() ? preferred : null) ??
        (project && !project.window.isDestroyed() ? project.window : null) ??
        port.focusedWindow() ??
        windows.find((candidate) => candidate.isVisible()) ??
        windows[0];
      if (!window || window.isDestroyed()) {
        if (!navigationWindowCreation) {
          navigationWindowCreation = owner
            .openPrimary({ initialRoute: port.navigationRoute(target) })
            .finally(() => {
              navigationWindowCreation = null;
            });
          await navigationWindowCreation;
          return;
        }
        await navigationWindowCreation;
        await owner.openOrFocusNavigation(target, options);
        return;
      }
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
      const deliverable = port.deliverNavigation(
        window.webContentsId,
        window === project?.window ? project.target : target,
      );
      if (deliverable) window.sendNavigation(deliverable);
    },
    async restoreWhenActivated() {
      if (port.windows().length === 0) await owner.openPrimary();
    },
    takePendingProject: (webContentsId) => pendingProjects.take(webContentsId),
  };
  return owner;
}
