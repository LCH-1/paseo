import { describe, expect, it } from "vitest";
import {
  placeNewWindowOnSourceMonitor,
  readWindowsWindowPlacement,
  resolveWindowMonitorBounds,
} from "./windows-window-placement.js";

const primary = { id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1040 } };
const left = { id: 2, workArea: { x: -1600, y: 20, width: 1600, height: 900 } };
const saved = { x: -1500, y: 80, width: 1000, height: 700, isMaximized: false };

describe("Windows window placement", () => {
  it("uses the saved monitor's relative origin when Windows rearranges the work areas", () => {
    const right = { id: left.id, workArea: { x: 1920, y: 120, width: 1600, height: 900 } };
    expect(resolveWindowMonitorBounds(saved, left, [primary, right])).toEqual({
      ...saved,
      x: 2020,
      y: 180,
    });
  });

  it("accepts legacy coordinates, and lets Windows place a disconnected monitor's window", () => {
    expect(resolveWindowMonitorBounds(saved, undefined, [primary, left])).toEqual(saved);
    expect(resolveWindowMonitorBounds(saved, left, [primary])).toEqual({
      width: 1000,
      height: 700,
      isMaximized: false,
    });
  });

  it("preserves the exact location of a reachable window when its monitor has not changed", () => {
    const partial = { ...saved, y: 5 };
    expect(resolveWindowMonitorBounds(partial, left, [primary, left])).toEqual(partial);
  });

  it("keeps a new window and its preferred size within the opening window's monitor", () => {
    expect(placeNewWindowOnSourceMonitor(saved, { x: -900, y: 220 }, left)).toEqual({
      ...saved,
      x: -1000,
      y: 220,
    });
  });

  it("accepts persisted monitor and desktop IDs without requiring them on old installs", () => {
    const desktopId = "{6D7660C8-10CC-4137-B5BD-DFBBB3181E58}";
    expect(readWindowsWindowPlacement({ monitor: left, desktopId })).toEqual({
      monitor: left,
      desktopId,
    });
    expect(readWindowsWindowPlacement(undefined)).toBeUndefined();
    expect(readWindowsWindowPlacement({ desktopId: "invalid" })).toBeUndefined();
  });
});
