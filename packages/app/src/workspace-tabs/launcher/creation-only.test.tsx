/** @vitest-environment jsdom */
import { cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { getPanelRegistration } from "@/panels/panel-registry";
import { NewTabLauncherProvider, useWorkspaceTabLaunchCatalog } from "./index";

vi.mock("expo-router", () => ({ useRouter: () => ({}) }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("@/plugins/icons", () => ({}));
vi.mock("@/plugins/workspace-panels/resolution", () => ({}));
vi.mock("@/utils/host-routes", () => ({}));
vi.mock("@/hooks/use-daemon-config", () => ({ useDaemonConfig: () => ({}) }));
vi.mock("@/constants/layout", () => ({ useIsCompactFormFactor: () => false }));
vi.mock("@/plugins/registry", () => ({ useInstalledPlugins: () => [] }));
vi.mock("@/panels/panel-registry", () => ({ getPanelRegistration: vi.fn() }));

const launch = vi.fn();
const launcher = {
  launch,
  creationOnly: true,
  showChanges: false,
  showPullRequest: false,
  showBrowser: false,
  terminalDisabled: true,
};

afterEach(cleanup);

it("can open a draft from a cold history or new tab before workspace panels register", () => {
  const { result } = renderHook(
    () =>
      useWorkspaceTabLaunchCatalog({
        serverId: "cold",
        purpose: "primary",
        host: "main",
        surface: "menu",
      }),
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <NewTabLauncherProvider value={launcher}>{children}</NewTabLauncherProvider>
      ),
    },
  );

  expect(getPanelRegistration).not.toHaveBeenCalled();
  const items = result.current.flatMap((group) => group.items);
  expect(items.map((item) => item.id)).toEqual(["agent"]);
  items[0]?.launch({ kind: "open" });
  expect(launch).toHaveBeenCalledWith({ kind: "agent" }, { kind: "open" });
});
