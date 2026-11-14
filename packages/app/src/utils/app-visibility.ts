import { AppState } from "react-native";
import { isNative } from "@/constants/platform";
import { getIsScreenLocked } from "@/utils/screen-lock";

interface AppVisibilityInput {
  appState: string;
  native: boolean;
  documentVisible: boolean;
  /**
   * The desktop session is locked. Chromium misses a lock that began before the app started and
   * keeps such a window visible until the first unlock; the desktop app reports it instead.
   */
  screenLocked?: boolean;
}

interface ActiveAppVisibilityInput extends AppVisibilityInput {
  windowFocused: boolean;
}

export function isAppVisible(input: AppVisibilityInput): boolean {
  return (
    input.appState === "active" &&
    (input.native || input.documentVisible) &&
    input.screenLocked !== true
  );
}

export function isAppActivelyVisible(input: ActiveAppVisibilityInput): boolean {
  return isAppVisible(input) && (input.native || input.windowFocused);
}

function getDocumentVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState === "visible";
}

function getWindowFocused(): boolean {
  return (
    typeof document === "undefined" ||
    typeof document.hasFocus !== "function" ||
    document.hasFocus()
  );
}

export function getIsAppVisible(appState: string = AppState.currentState): boolean {
  return isAppVisible({
    appState,
    native: isNative,
    documentVisible: getDocumentVisible(),
    screenLocked: getIsScreenLocked(),
  });
}

export function getIsAppActivelyVisible(appState: string = AppState.currentState): boolean {
  return isAppActivelyVisible({
    appState,
    native: isNative,
    documentVisible: getDocumentVisible(),
    screenLocked: getIsScreenLocked(),
    windowFocused: getWindowFocused(),
  });
}
