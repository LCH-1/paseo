import { useSessionStore } from "@/stores/session-store";
import { onOnlineHostFeaturesChange } from "@/runtime/host-features";
import { readWorkspaceHead, type WorkspaceHeadStore } from "./head";
import { connectedArchiveHosts, isWorkspaceActive } from "./host-search";
import { latestArchiveFirst, type ArchivedWorkspace } from "./hosts";

export interface HeldArchivedWorkspaces {
  /** Latest archive first. The same array until a workspace leaves. */
  get(): readonly ArchivedWorkspace[];
  release(): void;
}

function stillArchived(workspaces: readonly ArchivedWorkspace[]): readonly ArchivedWorkspace[] {
  return workspaces.filter(
    (workspace) => !isWorkspaceActive(workspace.serverId, workspace.workspaceId),
  );
}

/**
 * Hold the latest archived workspaces from each connected host. Wait for the first head on a
 * newly connected host, then keep that snapshot. Unarchived workspaces leave the held list.
 */
export function holdLatestArchivedWorkspaces(input: {
  includeBackground: boolean;
  onChange(): void;
}): HeldArchivedWorkspaces {
  const taken: ArchivedWorkspace[] = [];
  function capture(serverId: string, store: WorkspaceHeadStore): boolean {
    const head = readWorkspaceHead(serverId, store);
    if (!head) return false;
    for (const row of head.rows) {
      if (input.includeBackground || !row.background) taken.push(row.workspace);
    }
    return true;
  }
  let current: readonly ArchivedWorkspace[] = [];
  function refresh() {
    const next = stillArchived(taken);
    if (next.length === current.length && next.every((row, index) => row === current[index])) {
      return;
    }
    current = next;
    input.onChange();
  }
  const examined = new Set<string>();
  const stopHeads: Array<() => void> = [];
  function attachAvailableHeads() {
    for (const { serverId, head } of connectedArchiveHosts().listing) {
      if (!head || examined.has(serverId)) continue;
      examined.add(serverId);
      if (capture(serverId, head)) continue;
      let captured = false;
      stopHeads.push(
        head.subscribe(() => {
          if (captured || !capture(serverId, head)) return;
          captured = true;
          taken.sort(latestArchiveFirst);
          refresh();
        }),
      );
    }
    taken.sort(latestArchiveFirst);
    refresh();
  }
  attachAvailableHeads();
  const stopHosts = onOnlineHostFeaturesChange(
    ["workspaceArchiveList", "archiveHeads"],
    attachAvailableHeads,
  );
  const stopSessions = useSessionStore.subscribe((state, previous) => {
    if (state.sessions !== previous.sessions) refresh();
  });
  return {
    get: () => current,
    release() {
      stopSessions();
      stopHosts();
      for (const stop of stopHeads) stop();
    },
  };
}
