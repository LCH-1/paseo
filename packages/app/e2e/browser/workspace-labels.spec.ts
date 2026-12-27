import { openSidebarDisplayPreferences } from "../support/helpers/hosts";
import { expect, test } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { getServerId } from "../support/helpers/server-id";
import { seedWorkspace } from "../support/helpers/seed-client";
import { waitForSidebarHydration } from "../support/helpers/workspace-ui";
import { openWorkspaceSidebarKebab } from "../support/helpers/sidebar";
import { daemonWsRoutePattern } from "../support/helpers/daemon-port";
import { parseWsJsonFrame } from "../support/helpers/ws-frames";

interface SessionEnvelope {
  type?: string;
  message?: { type?: string; requestId?: string };
}

async function readWorkspaceLabels(seeded: Awaited<ReturnType<typeof seedWorkspace>>) {
  const workspaces = await seeded.client.fetchWorkspaces();
  for (const workspace of workspaces.entries) {
    if (workspace.id === seeded.workspaceId) return workspace.labels?.slice().sort();
  }
  return undefined;
}

async function installWorkspaceLabelMutationFailure(page: import("@playwright/test").Page) {
  let failNextUpdate = false;
  await page.routeWebSocket(daemonWsRoutePattern(), (browser) => {
    const server = browser.connectToServer();
    browser.onMessage((message) => {
      const envelope = parseWsJsonFrame<SessionEnvelope>(message);
      if (!envelope) {
        server.send(message);
        return;
      }
      const request = envelope?.type === "session" ? envelope.message : null;
      const failing = failNextUpdate && request?.type === "workspace.label.update.request";
      if (failing && request?.type && request.requestId) {
        failNextUpdate = false;
        browser.send(
          JSON.stringify({
            type: "session",
            message: {
              type: "rpc_error",
              payload: {
                requestId: request.requestId,
                requestType: request.type,
                error: "Injected label mutation failure.",
                code: "handler_error",
              },
            },
          }),
        );
        return;
      }
      server.send(message);
    });
    server.onMessage((message) => browser.send(message));
  });
  return {
    failNextUpdate() {
      failNextUpdate = true;
    },
  };
}

async function size(locator: import("@playwright/test").Locator) {
  const { width, height } = await settled(locator);
  return { width, height };
}

/**
 * Waits until an element is on screen and stops moving, and returns where it settled.
 *
 * The flyout scales in and the sidebar behind it re-lays out as the filter changes, so a rail
 * measured mid-animation is not a rail — and a measurement built from two `boundingBox()` calls
 * would take its two halves from two different frames. A row that has not been laid out yet has
 * no box at all; that is not settled either, so the poll keeps waiting instead of failing.
 */
async function settled(locator: import("@playwright/test").Locator) {
  const last: { box: Awaited<ReturnType<typeof locator.boundingBox>>; key: string | null } = {
    box: null,
    key: null,
  };
  await expect
    .poll(async () => {
      const current = await locator.boundingBox();
      const key = current ? JSON.stringify(current) : null;
      const stable = key !== null && key === last.key;
      last.box = current;
      last.key = key;
      return stable;
    })
    .toBe(true);
  if (!last.box) throw new Error("a settled element has a box");
  return last.box;
}

async function expectCompactActions(page: import("@playwright/test").Page, key: string) {
  await expect(page.getByTestId("sidebar-workspace-menu-archive-" + key)).toBeVisible();
  await expect(page.getByTestId("sidebar-workspace-menu-rename-" + key)).toBeVisible();
  for (const action of ["copy-path", "mark-as-unread", "pin", "labels", "select"]) {
    await expect(page.getByTestId("sidebar-workspace-menu-" + action + "-" + key)).toHaveCount(0);
  }
}

test.describe("Workspace labels", () => {
  test.describe.configure({ timeout: 180_000 });

  test("keeps label filters reachable when no workspaces match", async ({ page }) => {
    const seeded = await seedWorkspace({ repoPrefix: "workspace-labels-no-matches-" });
    try {
      await seeded.client.setWorkspaceLabel({
        workspaceId: seeded.workspaceId,
        label: { name: "Unused", color: "red" },
        assigned: true,
      });
      await seeded.client.setWorkspaceLabel({
        workspaceId: seeded.workspaceId,
        label: { name: "Unused", color: "red" },
        assigned: false,
      });
      await gotoAppShell(page);

      await openSidebarDisplayPreferences(page);
      await page.getByTestId("sidebar-display-label-filter").click();
      // Clear only exists once something is filtered, so the row has to be selected first.
      await expect(page.getByTestId("sidebar-label-filter-clear")).toBeHidden();
      await page.getByTestId("sidebar-label-filter-option-Unused").click();

      await expect(page.getByText("No workspaces match", { exact: true })).toBeVisible();
      await expect(page.getByTestId("sidebar-project-empty-state")).toBeHidden();
      await expect(page.getByTestId("sidebar-footer-overflow")).toBeVisible();

      // Emptying the sidebar swaps the list's body and nothing above it, so the page the filter
      // was set on is still up over the empty state and clearing it is one press away.
      await expect(page.getByTestId("sidebar-label-filter-clear")).toBeVisible();
      await page.getByTestId("sidebar-label-filter-clear").click();
      await expect(
        page.getByTestId(`sidebar-workspace-row-${getServerId()}:${seeded.workspaceId}`),
      ).toBeVisible();

      // Re-apply the empty filter from the still-open Labels page, close the menu, and clear from
      // the empty-state action row.
      await page.getByTestId("sidebar-label-filter-option-Unused").click();
      await page.keyboard.press("Escape");
      const clearRow = page
        .getByTestId("sidebar-filter-empty-state")
        .getByRole("button", { name: "Clear filters", exact: true });
      await expect(clearRow).toBeVisible();
      await clearRow.click();
      await expect(page.getByTestId("sidebar-filter-empty-state")).toBeHidden();
      await expect(
        page.getByTestId(`sidebar-workspace-row-${getServerId()}:${seeded.workspaceId}`),
      ).toBeVisible();
    } finally {
      await seeded.cleanup();
    }
  });

  test("keeps assigned labels while simplifying menus, filtering and editing", async ({ page }) => {
    const seeded = await seedWorkspace({ repoPrefix: "workspace-labels-" });
    const unlabelled = await seedWorkspace({ repoPrefix: "workspace-labels-unlabelled-" });
    try {
      const mutationFailure = await installWorkspaceLabelMutationFailure(page);

      for (const label of [
        { name: "Urgent", color: "red" },
        { name: "Frontend", color: "red" },
      ] as const) {
        await seeded.client.setWorkspaceLabel({
          workspaceId: seeded.workspaceId,
          label,
          assigned: true,
        });
      }
      await gotoAppShell(page);
      await test.step("row context and overflow menus keep the same compact actions", async () => {
        const key = getServerId() + ":" + seeded.workspaceId;
        await page.getByTestId("sidebar-workspace-row-" + key).click({ button: "right" });
        await expectCompactActions(page, key);
        await page.keyboard.press("Escape");
        await openWorkspaceSidebarKebab(page, seeded.workspaceId);
        await expectCompactActions(page, key);
        await page.keyboard.press("Escape");
        await seeded.client.setWorkspacePinned(seeded.workspaceId, true);
        await expect(page.getByTestId("sidebar-pinned-section")).toBeVisible();
        await openWorkspaceSidebarKebab(page, seeded.workspaceId);
        await expectCompactActions(page, key);
        await page.getByTestId("sidebar-workspace-menu-unpin-" + key).click();
        await expect(page.getByTestId("sidebar-pinned-section")).toBeHidden();
        await expect.poll(readWorkspaceLabels.bind(null, seeded)).toEqual(["Frontend", "Urgent"]);
      });
      await test.step("a label row filters on one press and clears on the next", async () => {
        const labelledRow = page.getByTestId(
          `sidebar-workspace-row-${getServerId()}:${seeded.workspaceId}`,
        );
        const unlabelledRow = page.getByTestId(
          `sidebar-workspace-row-${getServerId()}:${unlabelled.workspaceId}`,
        );
        await openSidebarDisplayPreferences(page);
        await page.getByTestId("sidebar-display-label-filter").click();

        const urgent = page.getByTestId("sidebar-label-filter-option-Urgent");
        const frontend = page.getByTestId("sidebar-label-filter-option-Frontend");
        const unlabelledLabel = page.getByTestId("sidebar-label-filter-option-unlabelled");
        // A row is one control, so the only thing on it that could move is the check the engine
        // draws — measured before anything is filtered, and again once a row carries one.
        const atRest = await size(urgent);

        // One press in, one press out, and the row is the whole target either way.
        await urgent.click();
        await expect(urgent).toHaveAttribute("aria-checked", "true");
        await expect(labelledRow).toBeVisible();
        await expect(unlabelledRow).toBeHidden();
        expect(await size(urgent)).toEqual(atRest);

        await urgent.click();
        await expect(urgent).toHaveAttribute("aria-checked", "false");
        await expect(labelledRow).toBeVisible();
        await expect(unlabelledRow).toBeVisible();
        expect(await size(urgent)).toEqual(atRest);

        // Unlabelled is a first-class filter option.
        await unlabelledLabel.click();
        await expect(labelledRow).toBeHidden();
        await expect(unlabelledRow).toBeVisible();

        // Selection is deliberately OR-only: labels and Unlabelled together include both rows.
        await urgent.click();
        await expect(labelledRow).toBeVisible();
        await expect(unlabelledRow).toBeVisible();

        // Clear restores the complete sidebar without leaving the filter page.
        await page.getByTestId("sidebar-label-filter-clear").click();
        await expect(page.getByTestId("sidebar-filter-empty-state")).toBeHidden();
        await expect(page.getByTestId("sidebar-label-filter-clear")).toBeHidden();
        await expect(labelledRow).toBeVisible();
        await expect(unlabelledRow).toBeVisible();
        await expect(urgent).toHaveAttribute("aria-checked", "false");
        await expect(frontend).toHaveAttribute("aria-checked", "false");
        await expect(unlabelledLabel).toHaveAttribute("aria-checked", "false");

        await page.keyboard.press("Escape");
      });

      await test.step("editing a label is one operation and preserves its assignments", async () => {
        await openSidebarDisplayPreferences(page);
        await page.getByTestId("sidebar-display-label-filter").click();
        await page.getByTestId("sidebar-label-manage").click();
        await expect(page.getByText("Manage labels", { exact: true })).toBeVisible();

        await page.getByTestId("workspace-label-manager-search").fill("urg");
        await expect(page.getByTestId("workspace-label-manager-label-Frontend")).toBeHidden();
        await page.getByTestId("workspace-label-manager-search").fill("");
        await expect(page.getByTestId("workspace-label-manager-label-Frontend")).toBeVisible();

        // A row is a label, not a button that swaps the surface — the pencil opens the edit, and
        // it is only reachable once the row is hovered, the way it is only visible then.
        await page.getByTestId("workspace-label-manager-label-Urgent").hover();
        await page.getByTestId("workspace-label-manager-edit-Urgent").click();
        // Phase 1's swatch names a colour by itself; the old "{{color}} label color" string is
        // no longer rendered anywhere.
        await expect(page.getByRole("radio", { name: "Red" })).toBeChecked();
        await expect(page.getByRole("radio", { name: "Sky" })).not.toBeChecked();

        await page.getByTestId("workspace-label-manager-name").fill("Priority");
        await page.getByRole("radio", { name: "Amber" }).click();
        // Picking a colour picks a colour: nothing has left for the host yet.
        await expect(page.getByTestId("workspace-label-manager-save")).toBeVisible();

        mutationFailure.failNextUpdate();
        await page.getByTestId("workspace-label-manager-save").click();
        await expect(page.getByTestId("workspace-label-manager-error")).toContainText(
          "Injected label mutation failure.",
        );
        // Nothing half-applied: the view is still open on the draft exactly as typed.
        await expect(page.getByTestId("workspace-label-manager-name")).toHaveValue("Priority");
        await expect(page.getByRole("radio", { name: "Amber" })).toBeChecked();

        await page.getByTestId("workspace-label-manager-save").click();
        await expect(page.getByTestId("workspace-label-manager-label-Priority")).toBeVisible();
        await expect(page.getByTestId("workspace-label-manager-label-Urgent")).toBeHidden();
        await expect.poll(readWorkspaceLabels.bind(null, seeded)).toEqual(["Frontend", "Priority"]);
      });
    } finally {
      await unlabelled.cleanup();
      await seeded.cleanup();
    }
  });

  test.describe("compact sidebar", () => {
    test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

    test("keeps the overflow menu compact without dropping labels", async ({ page }) => {
      const seeded = await seedWorkspace({ repoPrefix: "workspace-labels-touch-" });
      try {
        await seeded.client.setWorkspaceLabel({
          workspaceId: seeded.workspaceId,
          label: { name: "Touch", color: "red" },
          assigned: true,
        });
        await gotoAppShell(page);
        await page.getByRole("button", { name: "Open menu", exact: true }).click();
        await waitForSidebarHydration(page);

        const serverId = getServerId();
        await page.getByTestId(`sidebar-workspace-kebab-${serverId}:${seeded.workspaceId}`).click();
        await expectCompactActions(page, serverId + ":" + seeded.workspaceId);
        await expect.poll(readWorkspaceLabels.bind(null, seeded)).toEqual(["Touch"]);
      } finally {
        await seeded.cleanup();
      }
    });
  });
});
