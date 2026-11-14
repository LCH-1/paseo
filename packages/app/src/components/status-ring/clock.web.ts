import { useCallback, useLayoutEffect, useRef, type RefCallback } from "react";
import type { View as NativeView } from "react-native";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { getStatusRingStepRotation } from "@/components/status-ring/geometry";
import { getRunningIndicatorTicker } from "@/utils/running-indicator-ticker";

// Every ring in the window shares one rotation and one ticker subscription. The rotation is
// written straight onto each rotator: an infinite Web Animation made the compositor produce a
// frame every vsync for as long as any agent ran, while the ticker turns the ring 30° at a time
// about 13 times a second and stops while the window is hidden. A ring in a hidden retained
// panel (display: none) leaves the set until its panel is shown again.
const ringElements = new Set<HTMLElement>();
let shownRotation: number | null = null;
let stopTicking: (() => void) | null = null;

function applyRotation(element: HTMLElement, rotation: number): void {
  element.style.transform = `rotate(${rotation}deg)`;
}

function showRotationAt(nowMs: number): void {
  const rotation = getStatusRingStepRotation(nowMs);
  if (rotation === shownRotation) return;
  shownRotation = rotation;
  for (const element of ringElements) applyRotation(element, rotation);
}

function addRing(element: HTMLElement): void {
  ringElements.add(element);
  if (stopTicking) {
    if (shownRotation !== null) applyRotation(element, shownRotation);
    return;
  }
  stopTicking = getRunningIndicatorTicker().subscribe(showRotationAt);
}

function removeRing(element: HTMLElement): void {
  if (!ringElements.delete(element) || ringElements.size > 0) return;
  stopTicking?.();
  stopTicking = null;
  shownRotation = null;
}

export function useStatusRingAnimationRef(): RefCallback<NativeView> {
  const panelActive = useRetainedPanelActive();
  const arcElement = useRef<HTMLElement | null>(null);
  const setArcElement = useCallback((instance: NativeView | null) => {
    arcElement.current = instance instanceof HTMLElement ? instance : null;
  }, []);

  useLayoutEffect(() => {
    const element = arcElement.current;
    if (!element || !panelActive) {
      return;
    }

    addRing(element);
    return () => {
      removeRing(element);
    };
  }, [panelActive]);

  return setArcElement;
}
