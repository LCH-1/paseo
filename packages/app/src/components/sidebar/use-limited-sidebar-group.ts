import { useSidebarRevealStore } from "@/stores/sidebar-reveal-store";
import { useEffect, useMemo, useRef } from "react";
import {
  selectSidebarGroupVisibility,
  type SidebarGroupItem,
  type SidebarGroupVisibility,
  type SidebarGroupVisibilityPolicy,
} from "./sidebar-group-visibility";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";

const PINNED_POLICY = { kind: "pinned" } as const;

interface LimitedSidebarGroupInput<T> {
  items: readonly T[];
  selection: ActiveWorkspaceSelection | null;
  /**
   * Whether the user revealed the whole group. The caller owns it: a native drop remounts the
   * rows it moved, and a reveal held inside a row would reset with them.
   */
  expanded: boolean;
  onReveal?: () => void;
  /** The container is folded to its header; only the open workspace's row stays. */
  collapsed: boolean;
  policy?: SidebarGroupVisibilityPolicy<T>;
}

export function useLimitedSidebarGroup<T extends SidebarGroupItem>({
  items,
  selection,
  expanded,
  onReveal,
  collapsed,
  policy = PINNED_POLICY,
}: LimitedSidebarGroupInput<T>): SidebarGroupVisibility<T> {
  const request = useSidebarRevealStore((state) => state.request);
  const processed = useRef(0);
  const result = useMemo(
    () => selectSidebarGroupVisibility({ items, expanded, collapsed, policy, selection }),
    [collapsed, expanded, items, policy, selection],
  );
  useEffect(() => {
    if (!request || processed.current === request.sequence || collapsed || !onReveal) return;
    if (selection?.serverId !== request.serverId || selection.workspaceId !== request.workspaceId)
      return;
    if (
      !items.some(
        (item) => item.serverId === request.serverId && item.workspaceId === request.workspaceId,
      )
    )
      return;
    processed.current = request.sequence;
    if (result.leadingItem && !expanded) onReveal();
  }, [request, selection, items, collapsed, expanded, onReveal, result.leadingItem]);
  return result;
}
