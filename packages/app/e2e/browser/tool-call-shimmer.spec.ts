import type { Locator } from "@playwright/test";
import { test, expect } from "../support/fixtures";
import { gateSecondToolCall } from "../support/helpers/tool-call-gate";
import { expectComposerVisible } from "../support/helpers/composer";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";

const SHIMMER_TEXT_TEST_ID = "tool-call-shimmer-text";

// The running-indicator ticker moves the shimmer in 75ms steps along a sweep of at most 2.3s, so
// watching a little longer than that sees the whole sweep.
const SHIMMER_WATCH_MS = 2_600;

interface ShimmerEvidence {
  animationName: string;
  backgroundClip: string;
  backgroundImage: string;
  distinctPositions: number;
  label: string;
  maxPositionX: number;
  minPositionX: number;
  renderedWidth: number;
}

async function readShimmerEvidence(locator: Locator): Promise<ShimmerEvidence> {
  return locator.evaluate(
    async (root, { testId, watchMs }) => {
      const shimmer = root.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
      if (!shimmer) {
        throw new Error("Expected a running shimmer inside the badge");
      }
      const positions = new Set<number>();
      const deadline = performance.now() + watchMs;
      while (performance.now() < deadline) {
        const x = Number.parseFloat(shimmer.style.backgroundPosition);
        if (Number.isFinite(x)) positions.add(x);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const xs = Array.from(positions);
      const style = getComputedStyle(shimmer);
      return {
        animationName: style.animationName,
        backgroundClip: [style.backgroundClip, style.getPropertyValue("-webkit-background-clip")]
          .filter(Boolean)
          .join(" "),
        backgroundImage: style.backgroundImage,
        distinctPositions: xs.length,
        label: shimmer.textContent ?? "",
        maxPositionX: xs.length > 0 ? Math.max(...xs) : Number.NaN,
        minPositionX: xs.length > 0 ? Math.min(...xs) : Number.NaN,
        renderedWidth: shimmer.getBoundingClientRect().width,
      };
    },
    { testId: SHIMMER_TEXT_TEST_ID, watchMs: SHIMMER_WATCH_MS },
  );
}

function expectSweepingShimmer(evidence: ShimmerEvidence, name: string): void {
  expect(evidence.backgroundImage, `${name} shimmer gradient`).toContain("linear-gradient");
  expect(evidence.backgroundClip, `${name} shimmer clips its gradient to the text`).toContain(
    "text",
  );
  // A CSS animation of background-position repainted the text every display frame.
  expect(evidence.animationName, `${name} shimmer runs no CSS animation`).toBe("none");
  expect(
    evidence.distinctPositions,
    `${name} shimmer moved through ${evidence.distinctPositions} positions in ${SHIMMER_WATCH_MS}ms`,
  ).toBeGreaterThan(1);
}

test("measures an overview heading that becomes loading after its idle mount", async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  await page.addInitScript(() => {
    localStorage.setItem(
      "@paseo:app-settings",
      JSON.stringify({ chatDisplay: "collapseToolCalls" }),
    );
  });
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "tool-call-shimmer-",
    title: "Tool-call shimmer",
    model: "ten-second-stream",
  });

  try {
    const gate = await gateSecondToolCall(page, agent.agentId);
    await openAgentRoute(page, {
      workspaceId: agent.workspaceId,
      agentId: agent.agentId,
    });
    await expectComposerVisible(page);
    await agent.client.sendAgentMessage(agent.agentId, "Prove the overview shimmer lifecycle.");

    await gate.waitForFirstCompleted();
    const group = page.getByTestId("tool-call-group").first();
    await expect(group).toBeVisible();
    const idleGroupHandle = await group.elementHandle();
    if (!idleGroupHandle) {
      throw new Error("Expected the idle tool-call group to be mounted");
    }
    await expect(group.getByTestId(SHIMMER_TEXT_TEST_ID)).toHaveCount(0);

    await gate.waitForSecondRunning();
    gate.releaseSecondRunning();
    await expect(group.getByTestId(SHIMMER_TEXT_TEST_ID)).not.toHaveCount(0);
    const sameGroupNode = await group.evaluate(
      (node, previous) => node === previous,
      idleGroupHandle,
    );

    await group.click();
    const runningChild = page.getByTestId("tool-call-badge").last();
    await expect(runningChild).toBeVisible();
    const [header, child] = await Promise.all([
      readShimmerEvidence(group),
      readShimmerEvidence(runningChild),
    ]);
    const evidence = { sameGroupNode, header, child };
    await testInfo.attach("tool-call-shimmer-evidence", {
      body: JSON.stringify(evidence, null, 2),
      contentType: "application/json",
    });

    expect(sameGroupNode).toBe(true);
    expectSweepingShimmer(child, "Running child");
    expectSweepingShimmer(header, "Retained header");
    expect(child.maxPositionX).toBeGreaterThan(0);
    expect(
      header.maxPositionX,
      `The retained header rendered ${header.renderedWidth}px wide but its shimmer never swept past ${header.maxPositionX}px`,
    ).toBeGreaterThan(0);
  } finally {
    await agent.cleanup();
  }
});
