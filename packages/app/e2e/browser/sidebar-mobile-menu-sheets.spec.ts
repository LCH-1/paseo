import { expect, test, type Page } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { addConnectedHostAndReload } from "../support/helpers/hosts";
import { startIsolatedHostDaemon } from "../support/helpers/isolated-host-daemon";
import { projectEquivalenceViewKey } from "../support/helpers/project-view-key";
import { seedWorkspace } from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";
import { waitForSidebarHydration } from "../support/helpers/workspace-ui";

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

async function closeMenuSheet(page: Page): Promise<void> {
  const backdrop = page.getByRole("button", { name: "Bottom sheet backdrop" }).first();
  await backdrop.click({ position: { x: 12, y: 12 } });
  await expect(backdrop).not.toBeVisible({ timeout: 10_000 });
}

test("project and workspace kebabs open action sheets on compact layouts", async ({ page }) => {
  const seeded = await seedWorkspace({ repoPrefix: "sidebar-mobile-menu-sheet-" });

  try {
    await gotoAppShell(page);
    await page.getByRole("button", { name: "Open menu", exact: true }).click();
    await waitForSidebarHydration(page);

    await page.getByTestId("sidebar-display-preferences-menu").click();
    await expect(page.getByTestId("sidebar-display-grouping")).toBeVisible();
    await expect(page.getByTestId("sidebar-display-title-source")).toBeVisible();
    await expect(page.getByTestId("sidebar-display-show")).toBeVisible();
    await closeMenuSheet(page);

    await page
      .getByTestId(`sidebar-project-kebab-${projectEquivalenceViewKey(seeded.projectKey)}`)
      .click();

    await expect(page.getByRole("button", { name: "Bottom sheet backdrop" }).first()).toBeVisible({
      timeout: 10_000,
    });
    await expect(page.getByText("Project actions", { exact: true })).toBeVisible();
    await closeMenuSheet(page);

    const workspaceRow = page.getByTestId(
      `sidebar-workspace-row-${getServerId()}:${seeded.workspaceId}`,
    );
    await workspaceRow.hover();
    await workspaceRow
      .getByTestId(`sidebar-workspace-kebab-${getServerId()}:${seeded.workspaceId}`)
      .click();

    await expect(page.getByRole("button", { name: "Bottom sheet backdrop" }).first()).toBeVisible({
      timeout: 10_000,
    });
    await expect(page.getByText("Workspace actions", { exact: true })).toBeVisible();
  } finally {
    await seeded.cleanup();
  }
});

test("groups projects by host and keeps bulk and host actions tappable", async ({ page }) => {
  const primary = await seedWorkspace({ repoPrefix: "sidebar-mobile-primary-" });
  const secondDaemon = await startIsolatedHostDaemon("sidebar-mobile-secondary");
  let secondary: Awaited<ReturnType<typeof seedWorkspace>> | undefined;
  try {
    secondary = await seedWorkspace({
      repoPrefix: "sidebar-mobile-secondary-",
      port: secondDaemon.port,
    });
    await gotoAppShell(page);
    await addConnectedHostAndReload(page, {
      serverId: secondDaemon.serverId,
      label: "Secondary host",
      port: secondDaemon.port,
    });
    await page.getByRole("button", { name: "Open menu", exact: true }).tap();
    await waitForSidebarHydration(page);

    await page.getByTestId("sidebar-display-preferences-menu").tap();
    await page.getByTestId("sidebar-display-grouping").tap();
    await page.getByTestId("sidebar-grouping-host").tap();
    await expect(page.getByTestId("sidebar-display-preferences-content")).not.toBeVisible();

    const primaryId = getServerId();
    const secondaryId = secondDaemon.serverId;
    const primaryGroup = page.getByTestId(`sidebar-host-group-${primaryId}`);
    const secondaryGroup = page.getByTestId(`sidebar-host-group-${secondaryId}`);
    const primaryProject = primaryGroup.getByTestId(
      `sidebar-project-row-${projectEquivalenceViewKey(primary.projectKey)}`,
    );
    const secondaryProject = secondaryGroup.getByTestId(
      `sidebar-project-row-${projectEquivalenceViewKey(secondary.projectKey)}`,
    );
    await expect(primaryProject).toBeVisible();
    await expect(secondaryProject).toBeVisible();
    await expect(
      secondaryGroup.getByTestId(`sidebar-workspace-row-${primaryId}:${primary.workspaceId}`),
    ).toHaveCount(0);

    const allHosts = page.getByTestId("sidebar-collapse-all-hosts");
    await allHosts.tap();
    await expect(allHosts).toHaveAccessibleName("Expand all hosts");
    await expect(primaryProject).toHaveCount(0);
    await expect(secondaryProject).toHaveCount(0);
    await allHosts.tap();
    await expect(primaryProject).toBeVisible();
    await expect(secondaryProject).toBeVisible();

    const secondaryWorkspace = secondaryGroup.getByTestId(
      `sidebar-workspace-row-${secondaryId}:${secondary.workspaceId}`,
    );
    const projectToggle = secondaryGroup.getByTestId(
      `sidebar-collapse-host-projects-${secondaryId}`,
    );
    await expect(secondaryWorkspace).toBeVisible();
    await projectToggle.tap();
    await expect(secondaryProject).toBeVisible();
    await expect(secondaryWorkspace).toHaveCount(0);
    await expect(
      primaryGroup.getByTestId(`sidebar-workspace-row-${primaryId}:${primary.workspaceId}`),
    ).toBeVisible();
    await projectToggle.tap();
    await expect(secondaryWorkspace).toBeVisible();

    await secondaryGroup.getByTestId(`sidebar-host-kebab-${secondaryId}`).tap();
    await expect(page.getByTestId(`sidebar-host-menu-terminal-${secondaryId}`)).toBeVisible();
    await expect(
      page.getByTestId(`sidebar-host-menu-terminal-directory-${secondaryId}`),
    ).toBeVisible();
  } finally {
    await secondary?.cleanup();
    await secondDaemon.close();
    await primary.cleanup();
  }
});
