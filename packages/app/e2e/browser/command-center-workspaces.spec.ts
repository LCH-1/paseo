import { execFileSync } from "node:child_process";
import { expect } from "@playwright/test";
import { test } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { createIdleAgent } from "../support/helpers/archive-tab";
import { expectAgentTabActive } from "../support/helpers/launcher";
import { openCommandCenter } from "../support/helpers/command-center";
import { addOfflineHostAndReload } from "../support/helpers/hosts";
import { expectAppRoute } from "../support/helpers/route-assertions";
import { seedWorkspace } from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";
import { buildHostWorkspaceRoute } from "@/utils/host-routes";

const PRIMARY_HOST_LABEL = "Primary Host";
const SECONDARY_HOST_ID = "host-command-center-workspaces-secondary";
const WORKSPACE_TITLE = "Payments Refactor";
const WORKSPACE_BRANCH = "feature/cmd-k-workspaces";
const AGENT_TITLE = "Fix checkout retries";

test.describe("Command center workspaces", () => {
  test.describe.configure({ timeout: 180_000 });

  test("workspace results show their title, host, and branch and open the workspace", async ({
    page,
  }) => {
    const seeded = await seedWorkspace({
      repoPrefix: "command-center-workspace-",
      title: WORKSPACE_TITLE,
    });

    try {
      execFileSync("git", ["checkout", "-b", WORKSPACE_BRANCH], {
        cwd: seeded.repoPath,
        stdio: "ignore",
      });
      const refreshed = await seeded.client.checkoutRefresh(seeded.repoPath);
      if (!refreshed.success) {
        throw new Error(`Failed to refresh checkout: ${JSON.stringify(refreshed.error)}`);
      }
      const agent = await createIdleAgent(seeded.client, {
        cwd: seeded.repoPath,
        workspaceId: seeded.workspaceId,
        title: AGENT_TITLE,
      });

      await gotoAppShell(page);
      await addOfflineHostAndReload(page, {
        serverId: SECONDARY_HOST_ID,
        label: "Secondary Host",
        primaryLabel: PRIMARY_HOST_LABEL,
      });

      const panel = await openCommandCenter(page);
      const row = panel.getByTestId(
        `command-center-workspace-${getServerId()}:${seeded.workspaceId}`,
      );
      await expect(row).toBeVisible({ timeout: 30_000 });
      await expect(row).toContainText(WORKSPACE_TITLE);
      await expect(row).toContainText(WORKSPACE_BRANCH);

      // The subtitle disambiguates by project: host · project · branch (multi-host).
      const subtitle = row.getByTestId("command-center-workspace-subtitle");
      await expect(subtitle).toContainText(PRIMARY_HOST_LABEL);
      await expect(subtitle).toContainText(seeded.projectDisplayName);
      await expect(subtitle).toContainText(WORKSPACE_BRANCH);

      // The agent subtitle is unchanged by the shared-helper refactor.
      const agentRow = panel.getByTestId(`command-center-agent-${getServerId()}:${agent.id}`);
      await expect(agentRow).toContainText(AGENT_TITLE);
      await expect(agentRow).toContainText(PRIMARY_HOST_LABEL);
      await expect(agentRow).toContainText(WORKSPACE_TITLE);
      await expect(agentRow).not.toContainText(seeded.repoPath);

      const workspaceSectionTop = await panel
        .getByText("Workspaces", { exact: true })
        .evaluate((element) => element.getBoundingClientRect().top);
      const agentSectionTop = await panel
        .getByText("Agents", { exact: true })
        .evaluate((element) => element.getBoundingClientRect().top);
      expect(workspaceSectionTop).toBeLessThan(agentSectionTop);

      const input = panel.getByTestId("command-center-input");
      await input.fill(PRIMARY_HOST_LABEL);
      await expect(row).toBeVisible();
      await expect(agentRow).toBeVisible();

      await input.fill(WORKSPACE_BRANCH);
      await expect(row).toBeVisible();
      await expect(agentRow).not.toBeVisible();

      await input.fill(WORKSPACE_TITLE);
      await expect(row).toBeVisible();
      await expect(agentRow).toBeVisible();

      await input.fill(seeded.repoPath);
      await expect(agentRow).toBeVisible();
      await expect(row).not.toBeVisible();

      // The project name is now part of the workspace searchText.
      await input.fill(seeded.projectDisplayName);
      await expect(row).toBeVisible();

      await input.fill(AGENT_TITLE);
      await expect(agentRow).toBeVisible();
      await expect(row).not.toBeVisible();

      await input.fill(WORKSPACE_TITLE);
      await page.keyboard.press("Enter");

      await expectAppRoute(page, buildHostWorkspaceRoute(getServerId(), seeded.workspaceId), {
        timeout: 30_000,
      });

      await test.step("find an agent and open its workspace tab", async () => {
        const agentPanel = await openCommandCenter(page);
        await agentPanel.getByTestId("command-center-input").fill(AGENT_TITLE);
        await page.keyboard.press("Enter");
        await expectAgentTabActive(page, agent.id);
      });
    } finally {
      await seeded.cleanup();
    }
  });

  test("single-host workspace subtitle omits the host and shows project · branch", async ({
    page,
  }) => {
    const seeded = await seedWorkspace({
      repoPrefix: "command-center-workspace-single-",
      title: WORKSPACE_TITLE,
    });

    try {
      execFileSync("git", ["checkout", "-b", WORKSPACE_BRANCH], {
        cwd: seeded.repoPath,
        stdio: "ignore",
      });
      const refreshed = await seeded.client.checkoutRefresh(seeded.repoPath);
      if (!refreshed.success) {
        throw new Error(`Failed to refresh checkout: ${JSON.stringify(refreshed.error)}`);
      }

      // No secondary host: with a single host, the host label is gated away.
      await gotoAppShell(page);

      const panel = await openCommandCenter(page);
      const row = panel.getByTestId(
        `command-center-workspace-${getServerId()}:${seeded.workspaceId}`,
      );
      await expect(row).toBeVisible({ timeout: 30_000 });

      const subtitle = row.getByTestId("command-center-workspace-subtitle");
      await expect(subtitle).toHaveText(`${seeded.projectDisplayName} · ${WORKSPACE_BRANCH}`);
    } finally {
      await seeded.cleanup();
    }
  });

  test("selecting a project narrows workspace and agent search until the scope is cleared", async ({
    page,
  }) => {
    const primary = await seedWorkspace({ repoPrefix: "orchard-", title: WORKSPACE_TITLE });
    const secondary = await seedWorkspace({ repoPrefix: "harbor-", title: WORKSPACE_TITLE });

    try {
      const matchingAgents = await Promise.all(
        [primary, secondary].map((seeded) =>
          createIdleAgent(seeded.client, {
            cwd: seeded.repoPath,
            workspaceId: seeded.workspaceId,
            title: AGENT_TITLE,
          }),
        ),
      );

      await gotoAppShell(page);
      const panel = await openCommandCenter(page);
      const input = panel.getByTestId("command-center-input");
      const scope = panel.getByTestId("command-center-project-scope");
      const [primaryWorkspace, secondaryWorkspace] = [primary, secondary].map((seeded) =>
        panel.getByTestId(`command-center-workspace-${getServerId()}:${seeded.workspaceId}`),
      );
      const [primaryAgent, secondaryAgent] = matchingAgents.map((agent) =>
        panel.getByTestId(`command-center-agent-${getServerId()}:${agent.id}`),
      );

      await input.fill("orchard");
      const projectRow = panel.getByTestId("command-center-project-result").filter({
        hasText: primary.projectDisplayName,
      });
      await expect(projectRow).toBeVisible();
      await expect(panel.getByText("Projects", { exact: true })).toBeVisible();
      await input.press("Enter");
      await expect(scope).toContainText(primary.projectDisplayName);
      await expect(input).toHaveValue("");
      await expect(input).toBeFocused();

      await input.fill(WORKSPACE_TITLE);
      await expect(primaryWorkspace).toBeVisible();
      await expect(primaryAgent).toBeVisible();
      await expect(secondaryWorkspace).toBeHidden();
      await expect(secondaryAgent).toBeHidden();
      await expect(panel.getByTestId("command-center-project-result")).toHaveCount(0);

      await scope.click();
      await expect(scope).toBeHidden();
      await expect(input).toBeFocused();
      await expect(secondaryWorkspace).toBeVisible();
      await expect(secondaryAgent).toBeVisible();

      await input.fill("orchard");
      await projectRow.click();
      await expect(scope).toContainText(primary.projectDisplayName);
      await input.press("Escape");
      await expect(scope).toBeHidden();
      await expect(input).toBeVisible();

      await input.fill("orchard");
      await projectRow.click();
      await input.fill(AGENT_TITLE);
      await input.press("Enter");
      await expectAgentTabActive(page, matchingAgents[0].id);
    } finally {
      await secondary.cleanup();
      await primary.cleanup();
    }
  });
});
