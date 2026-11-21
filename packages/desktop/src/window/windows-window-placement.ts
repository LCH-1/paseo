import {
  clampWindowStateToWorkAreas,
  type WindowState,
  type WorkArea,
} from "../settings/window-state.js";

export interface WindowMonitor {
  id: number;
  workArea: WorkArea;
}

export interface WindowsWindowPlacement {
  monitor?: WindowMonitor;
  desktopId?: string;
}

const desktopGuid = /^\{[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\}$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function readWindowsWindowPlacement(value: unknown): WindowsWindowPlacement | undefined {
  if (!isRecord(value)) return;
  const placement: WindowsWindowPlacement = {};
  if (typeof value.desktopId === "string" && desktopGuid.test(value.desktopId)) {
    placement.desktopId = value.desktopId;
  }
  const monitor = value.monitor;
  if (isRecord(monitor) && typeof monitor.id === "number" && Number.isSafeInteger(monitor.id)) {
    const area = monitor.workArea;
    if (
      isRecord(area) &&
      typeof area.x === "number" &&
      Number.isFinite(area.x) &&
      typeof area.y === "number" &&
      Number.isFinite(area.y) &&
      typeof area.width === "number" &&
      Number.isFinite(area.width) &&
      area.width > 0 &&
      typeof area.height === "number" &&
      Number.isFinite(area.height) &&
      area.height > 0
    ) {
      placement.monitor = {
        id: monitor.id,
        workArea: { x: area.x, y: area.y, width: area.width, height: area.height },
      };
    }
  }
  return placement.desktopId || placement.monitor ? placement : undefined;
}

export function resolveWindowMonitorBounds(
  state: WindowState,
  savedMonitor: WindowMonitor | undefined,
  displays: WindowMonitor[],
): WindowState {
  const target = savedMonitor && displays.find(({ id }) => id === savedMonitor.id);
  if (!savedMonitor || !target || state.x === undefined || state.y === undefined) {
    return clampWindowStateToWorkAreas(
      state,
      displays.map((display) => display.workArea),
    );
  }

  const { workArea } = target;
  const { x, y, width, height } = savedMonitor.workArea;
  if (
    x === workArea.x &&
    y === workArea.y &&
    width === workArea.width &&
    height === workArea.height
  ) {
    const reachable = clampWindowStateToWorkAreas(state, [workArea]);
    if (
      reachable.x !== undefined &&
      reachable.width === state.width &&
      reachable.height === state.height
    ) {
      return state;
    }
  }

  return fitWindowToWorkArea(
    state,
    { x: workArea.x + state.x - x, y: workArea.y + state.y - y },
    workArea,
  );
}

function fitWindowToWorkArea(
  state: WindowState,
  position: { x: number; y: number },
  workArea: WorkArea,
): WindowState {
  const fitWidth = Math.min(state.width, workArea.width);
  const fitHeight = Math.min(state.height, workArea.height);
  return {
    x: Math.min(Math.max(position.x, workArea.x), workArea.x + workArea.width - fitWidth),
    y: Math.min(Math.max(position.y, workArea.y), workArea.y + workArea.height - fitHeight),
    width: fitWidth,
    height: fitHeight,
    isMaximized: state.isMaximized,
  };
}

export function placeNewWindowOnSourceMonitor(
  state: WindowState,
  source: { x: number; y: number },
  monitor: WindowMonitor,
): WindowState {
  return fitWindowToWorkArea(
    { ...state, isMaximized: false },
    { x: source.x + 24, y: source.y + 24 },
    monitor.workArea,
  );
}
