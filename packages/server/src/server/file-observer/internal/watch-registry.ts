import { createObserverPaths, type ObserverPaths } from "./paths.js";

/**
 * The roots natively watched in this process. Windows keeps a directory from being renamed or
 * moved while a handle is open on anything below it, so whether a root may also hold a handle on
 * each directory below it depends on the roots other observations watch below it.
 *
 * Only root watches are recorded. A split's own directory watches lie strictly below another
 * observation's root only when both observe the same root, and two splits of one root must not
 * keep each other locked once whatever really held that root is gone.
 */
export interface NativeWatchRegistry {
  /** Records that `owner` watches `root`; the returned function forgets it, once. */
  hold(owner: object, root: string): () => void;
  /** Whether anyone but `owner` watches a root strictly below `root`. */
  isHeldBelow(root: string, owner: object): boolean;
  /** Calls `listener` whenever a root someone else watched is forgotten; returns its removal. */
  onRelease(owner: object, listener: () => void): () => void;
}

interface Hold {
  owner: object;
  root: string;
}

export function createNativeWatchRegistry(
  paths: Pick<ObserverPaths, "isInside" | "key">,
): NativeWatchRegistry {
  const holds = new Set<Hold>();
  const listeners = new Map<() => void, object>();
  return {
    hold(owner, root) {
      const hold: Hold = { owner, root };
      holds.add(hold);
      return () => {
        if (!holds.delete(hold)) return;
        for (const [listener, listenerOwner] of listeners) {
          if (listenerOwner !== owner) listener();
        }
      };
    },
    isHeldBelow(root, owner) {
      const rootKey = paths.key(root);
      for (const hold of holds) {
        if (hold.owner === owner || paths.key(hold.root) === rootKey) continue;
        if (paths.isInside(root, hold.root)) return true;
      }
      return false;
    },
    onRelease(owner, listener) {
      listeners.set(listener, owner);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

let shared: NativeWatchRegistry | null = null;

/** The registry every native backend in this process shares unless it is given its own. */
export function getSharedNativeWatchRegistry(): NativeWatchRegistry {
  shared ??= createNativeWatchRegistry(createObserverPaths(process.platform));
  return shared;
}
