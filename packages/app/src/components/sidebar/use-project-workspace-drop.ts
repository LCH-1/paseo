import { useMemo, useRef, useState, type RefObject } from "react";
import type { View } from "react-native";
import type { DraggableListPointerDrop } from "../draggable-list.types";
import { isWeb as platformIsWeb } from "@/constants/platform";
import { sidebarWorkspaceSelectionTargets } from "./sidebar-workspace-selection";
import { useSidebarWorkspaceGroups } from "./sidebar-workspace-groups";

function containsDropPoint(element: HTMLElement, point: { x: number; y: number }): boolean {
  const bounds = element.getBoundingClientRect();
  return (
    point.x >= bounds.left &&
    point.x < bounds.right &&
    point.y >= bounds.top &&
    point.y < bounds.bottom
  );
}

export function useProjectWorkspaceDrop(
  projectRef: RefObject<View | null>,
  projectKey: string,
  scopeKey: string,
  groups: ReturnType<typeof useSidebarWorkspaceGroups.getState>["projects"][string],
) {
  const moving = useRef<{ activeKey: string; keys: string[] } | null>(null);
  const selectionScope = useMemo(
    () => ({
      key: scopeKey,
      projectKey,
      visibleKeys: () => {
        const project = projectRef.current as unknown as HTMLElement | null;
        const testIdPrefix = "sidebar-workspace-row-";
        return Array.from(
          project?.querySelectorAll<HTMLElement>(`[data-testid^="${testIdPrefix}"]`) ?? [],
          (row) => (row.dataset.testid ?? "").slice(testIdPrefix.length),
        );
      },
    }),
    [scopeKey, projectKey, projectRef],
  );
  const [draggingGroupedRow, setDraggingGroupedRow] = useState(false);
  const [previewId, setPreviewId] = useState<string | null | undefined>();
  const pointerDrop = useMemo<DraggableListPointerDrop | undefined>(() => {
    if (!platformIsWeb) return undefined;
    const groupOf = (key: string) =>
      groups.find((group) => group.workspaceKeys.includes(key))?.id ?? null;
    const getMovingKeys = (key: string) =>
      moving.current?.activeKey === key ? moving.current.keys : [key];
    return {
      getMovingKeys,
      resolve: (activeKey, point) => {
        const project = projectRef.current as unknown as HTMLElement | null;
        if (!project || !containsDropPoint(project, point)) return { kind: "outside" };
        const targets = project.querySelectorAll<HTMLElement>(
          "[data-sidebar-workspace-drop-group]",
        );
        const destination = Array.from(targets).find((target) => containsDropPoint(target, point));
        const targetId = destination?.dataset.sidebarWorkspaceDropGroup ?? null;
        return getMovingKeys(activeKey).every((key) => groupOf(key) === targetId)
          ? { kind: "sort" }
          : { kind: "transfer", targetId };
      },
      onStart: (key) => {
        const keys = sidebarWorkspaceSelectionTargets(selectionScope, key);
        moving.current = { activeKey: key, keys };
        setDraggingGroupedRow(keys.some((target) => groupOf(target) !== null));
      },
      onPreview: (target) => {
        if (!target) setDraggingGroupedRow(false);
        setPreviewId(target?.kind === "transfer" ? target.targetId : undefined);
      },
      onTransfer: (key, target) =>
        useSidebarWorkspaceGroups.getState().assignMany(projectKey, getMovingKeys(key), target),
    };
  }, [groups, projectKey, selectionScope, projectRef]);
  return { pointerDrop, draggingGroupedRow, previewId, selectionScope };
}
