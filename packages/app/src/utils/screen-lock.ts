/**
 * Whether the desktop session this window lives in is locked, as reported by the desktop app
 * (see `desktop/electron/screen-lock.ts`). A locked window counts as hidden for app visibility.
 * It stays false in a browser and on native, where the platform's own visibility already says so.
 */
let screenLocked = false;
const listeners = new Set<() => void>();

export function getIsScreenLocked(): boolean {
  return screenLocked;
}

export function setScreenLocked(locked: boolean): void {
  if (locked === screenLocked) return;
  screenLocked = locked;
  for (const listener of Array.from(listeners)) listener();
}

export function subscribeToScreenLock(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
