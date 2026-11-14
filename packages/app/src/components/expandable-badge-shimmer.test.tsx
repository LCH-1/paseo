// @vitest-environment jsdom

import React from "react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { RUNNING_INDICATOR_TICK_MS } from "@/utils/running-indicator-ticker";

// message.tsx relies on the automatic JSX runtime that Vitest does not configure.
(globalThis as { React?: typeof React }).React = React;

const SHIMMER_TEXT_TEST_ID = "tool-call-shimmer-text";

// The badge renders no markdown, copy button, plan or tool-call detail, and their modules do not
// load under Node.
vi.mock("@/components/markdown/renderer", () => ({ MarkdownRenderer: () => null }));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn(), getStringAsync: vi.fn() }));
vi.mock("@/components/plan-card", () => ({ PlanCard: () => null }));
vi.mock("@/components/tool-call-details", () => ({ ToolCallDetailsContent: () => null }));

let ExpandableBadge: typeof import("@/components/message").ExpandableBadge;

// message.tsx loads React Native Web, Reanimated and the rest of the chat once.
beforeAll(async () => {
  ({ ExpandableBadge } = await import("@/components/message"));
}, 60_000);

let visibilityState: DocumentVisibilityState = "visible";
Object.defineProperty(document, "visibilityState", {
  configurable: true,
  get: () => visibilityState,
});

function setDocumentVisibility(next: DocumentVisibilityState): void {
  visibilityState = next;
  document.dispatchEvent(new Event("visibilitychange"));
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function shownPositions(container: HTMLElement): string[] {
  return Array.from(
    container.querySelectorAll<HTMLElement>(`[data-testid="${SHIMMER_TEXT_TEST_ID}"]`),
  ).map((element) => element.style.backgroundPosition);
}

function renderBadge(isLoading: boolean) {
  function Badge({ loading }: { loading: boolean }) {
    return (
      <ExpandableBadge
        label="Read"
        secondaryLabel="src/components/message.tsx"
        isExpanded={false}
        isLoading={loading}
      />
    );
  }
  const view = render(<Badge loading={isLoading} />);
  return {
    container: view.container,
    setLoading: (loading: boolean) => view.rerender(<Badge loading={loading} />),
  };
}

beforeEach(() => {
  vi.useFakeTimers({ now: 1_000_010 });
  setDocumentVisibility("visible");
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("ExpandableBadge web shimmer", () => {
  it("sweeps a running badge's text from the shared ticker instead of a CSS animation", async () => {
    const badge = renderBadge(true);

    const shimmers = Array.from(
      badge.container.querySelectorAll<HTMLElement>(`[data-testid="${SHIMMER_TEXT_TEST_ID}"]`),
    );
    expect(shimmers).toHaveLength(2);
    for (const shimmer of shimmers) {
      // jsdom drops the gradient itself; the text clip shows the shimmer style is applied.
      expect(shimmer.style.backgroundClip).toBe("text");
      // A CSS animation of background-position repainted the text every display frame.
      expect(shimmer.style.animation).toBe("");
      expect(shimmer.style.animationName).toBe("");
    }
    expect(document.head.innerHTML).not.toContain("@keyframes");

    const first = shownPositions(badge.container);
    expect(first.every((position) => position.endsWith("px 0px"))).toBe(true);
    await advance(RUNNING_INDICATOR_TICK_MS * 2);
    const second = shownPositions(badge.container);
    expect(second).not.toEqual(first);

    setDocumentVisibility("hidden");
    const hidden = shownPositions(badge.container);
    await advance(RUNNING_INDICATOR_TICK_MS * 10);
    expect(shownPositions(badge.container)).toEqual(hidden);
  });

  it("shows no shimmer while idle and starts one when the badge starts loading", async () => {
    const badge = renderBadge(false);
    expect(shownPositions(badge.container)).toEqual([]);

    act(() => badge.setLoading(true));
    expect(shownPositions(badge.container)).toHaveLength(2);

    act(() => badge.setLoading(false));
    expect(shownPositions(badge.container)).toEqual([]);
  });
});
