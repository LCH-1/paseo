import type { InlineListDrop } from "../draggable-list.types";
import { useCallback, useMemo, useReducer } from "react";
import type { DragEndEvent, DragStartEvent } from "@dnd-kit/core";
import { dragStateInitial, dragStateReducer, type DroppedOrder } from "./drag-reducer";
import { reorderItemsOnDragEnd } from "./reorder-items";

export interface DragReorderHandlers {
  onDragStart: (event: DragStartEvent) => void;
  onDragCancel: () => void;
  onDragEnd: (event: DragEndEvent) => void;
}

export interface DragReorderState<T> {
  activeId: string | null;
  items: T[];
  handlers: DragReorderHandlers;
}

/**
 * The owner's rows in the dropped order, or null once the owner's own order has changed since
 * the drop.
 */
function arrangeAsDropped<T>(
  data: T[],
  keys: string[],
  { order, replaces }: DroppedOrder,
): T[] | null {
  const ownerOrderUnchanged =
    keys.length === replaces.length && keys.every((key, index) => key === replaces[index]);
  if (!ownerOrderUnchanged) return null;

  const indexByKey = new Map(keys.map((key, index) => [key, index]));
  const arranged: T[] = [];
  for (const key of order) {
    const index = indexByKey.get(key);
    if (index !== undefined) arranged.push(data[index]);
  }
  return arranged.length === data.length ? arranged : null;
}

export function useDragReorderState<T>({
  data,
  keyExtractor,
  onDragEnd,
  onDragBegin,
  getMovingKeys,
  disabled = false,
}: {
  data: T[];
  keyExtractor: (item: T, index: number) => string;
  onDragEnd?: (items: T[], drop: InlineListDrop) => void;
  onDragBegin?: () => void;
  getMovingKeys?: (activeKey: string) => string[];
  disabled?: boolean;
}): DragReorderState<T> {
  const [state, dispatch] = useReducer(dragStateReducer<T>, undefined, dragStateInitial<T>);

  const keys = useMemo(() => data.map(keyExtractor), [data, keyExtractor]);
  const held = useMemo(
    () => (state.dropped ? arrangeAsDropped(data, keys, state.dropped) : null),
    [data, keys, state.dropped],
  );
  // The owner's order changed, so the dropped order has nothing left to stand in for.
  if (state.dropped && !held) dispatch({ type: "clear" });
  const items = state.dragItems ?? held ?? data;

  const handleDragStart = useCallback(
    (event: DragStartEvent) => {
      if (disabled) return;
      dispatch({ type: "start", id: String(event.active.id), items });
      onDragBegin?.();
    },
    [disabled, items, onDragBegin],
  );

  const clearDragState = useCallback(() => {
    dispatch({ type: "clear" });
  }, []);

  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      const { active, over } = event;
      const dragged = state.dragItems ?? data;
      dispatch({ type: "clear" });
      if (disabled) return;

      const reordered = reorderItemsOnDragEnd({
        items: dragged,
        activeId: String(active.id),
        activeIds: getMovingKeys?.(String(active.id)),
        overId: over ? String(over.id) : null,
        keyExtractor,
      });
      if (reordered && over)
        onDragEnd?.(reordered, { activeKey: String(active.id), overKey: String(over.id) });
    },
    [data, disabled, getMovingKeys, keyExtractor, onDragEnd, state.dragItems],
  );

  return {
    activeId: state.activeId,
    items,
    handlers: {
      onDragStart: handleDragStart,
      onDragCancel: clearDragState,
      onDragEnd: handleDragEnd,
    },
  };
}
