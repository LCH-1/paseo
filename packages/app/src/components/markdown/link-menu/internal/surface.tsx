import { useCallback, useMemo, type ReactElement } from "react";
import * as Clipboard from "expo-clipboard";
import { useTranslation } from "react-i18next";
import { withUnistyles } from "react-native-unistyles";
import type { LucideIcon } from "lucide-react-native";
// oxlint-disable-next-line import/no-unassigned-import -- Preserve Metro module IDs for installed Suite 0.21.6 tab plugins.
import "lucide-react-native/icons/arrow-right-to-line";
import Copy from "lucide-react-native/icons/copy";
import ExternalLink from "lucide-react-native/icons/external-link";
// oxlint-disable-next-line import/no-unassigned-import -- Preserve Metro module IDs for installed Suite 0.21.6 tab plugins.
import "lucide-react-native/icons/file-text";
import Globe from "lucide-react-native/icons/globe";
import { ContextMenuContent, ContextMenuItem } from "@/components/ui/context-menu";
import { getIsElectron } from "@/constants/platform";
import { useToast } from "@/contexts/toast-context";
import { openUrlInWorkspaceBrowser } from "@/desktop/browser/open-url-in-workspace";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import { openExternalUrl } from "@/utils/open-external-url";
import { useWorkspaceFileActions, WorkspaceFileActionItems } from "@/workspace/file-actions";
import type { OpenedLink } from "./types";

const TEST_ID = "markdown-link-menu";

const mutedIconMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const ThemedGlobe = withUnistyles(Globe);
const ThemedExternalLink = withUnistyles(ExternalLink);
const ThemedCopy = withUnistyles(Copy);

export function LinkMenuSurface({ link }: { link: OpenedLink }): ReactElement {
  return link.kind === "link" ? <UrlLinkMenu link={link} /> : <PathLinkMenu link={link} />;
}

function UrlLinkMenu({ link }: { link: Extract<OpenedLink, { kind: "link" }> }): ReactElement {
  const { t } = useTranslation();
  const toast = useToast();
  const { linkKind, url, workspace } = link;
  const openInWorkspaceBrowser = useMemo(() => {
    const workspaceId = workspace?.workspaceId;
    if (linkKind !== "web" || !getIsElectron() || !workspace || !workspaceId) return null;
    return () => openUrlInWorkspaceBrowser({ serverId: workspace.serverId, workspaceId, url });
  }, [linkKind, url, workspace]);
  const openLink = useCallback(() => {
    void openExternalUrl(url).catch((error) => {
      console.warn("[LinkMenu] Failed to open external URL", error);
      toast.error(t("workspace.linkActions.openFailed"));
    });
  }, [t, toast, url]);
  const copy = useCallback(() => {
    void Clipboard.setStringAsync(url).then(
      () => toast.copied(t("workspace.linkActions.linkCopiedLabel")),
      () => toast.error(t("workspace.tabs.toasts.copyFailed")),
    );
  }, [t, toast, url]);

  return (
    <ContextMenuContent testID={TEST_ID} sheetTitle={url}>
      {openInWorkspaceBrowser ? (
        <LinkItem
          icon={ThemedGlobe}
          onSelect={openInWorkspaceBrowser}
          testID={`${TEST_ID}-open-in-paseo`}
        >
          {t("workspace.linkActions.openInPaseo")}
        </LinkItem>
      ) : null}
      {linkKind === "internal" ? (
        <LinkItem icon={ThemedGlobe} onSelect={openLink} testID={`${TEST_ID}-open-in-paseo`}>
          {t("workspace.linkActions.openInPaseo")}
        </LinkItem>
      ) : (
        <LinkItem icon={ThemedExternalLink} onSelect={openLink} testID={`${TEST_ID}-open`}>
          {linkKind === "external-protocol"
            ? t("workspace.linkActions.openInExternalApp")
            : t("workspace.linkActions.openInDefaultBrowser")}
        </LinkItem>
      )}
      <LinkItem icon={ThemedCopy} onSelect={copy} testID={`${TEST_ID}-copy`}>
        {t("workspace.linkActions.copyLink")}
      </LinkItem>
    </ContextMenuContent>
  );
}

function PathLinkMenu({ link }: { link: Extract<OpenedLink, { kind: "path" }> }): ReactElement {
  const fileActions = useWorkspaceFileActions(link.workspace);
  const { lookup, inspection } = link;
  const shown = link.found ?? inspection.written;

  const actions = fileActions.actionsFor(shown.path, shown.kind, "chat").map(({ id }) => ({
    id,
    // Chosen before the host has answered, an action waits for the real path.
    run: () =>
      void lookup.then((found) => {
        if (!found) return inspection.reportNotFound();
        return fileActions
          .actionsFor(found.path, found.kind, "chat")
          .find((action) => action.id === id)
          ?.run();
      }),
  }));

  return (
    <ContextMenuContent testID={TEST_ID} sheetTitle={shown.path}>
      <WorkspaceFileActionItems
        actions={actions}
        directory={shown.kind === "directory"}
        revealTargetName={fileActions.revealTargetName}
        testIDBase={TEST_ID}
      />
    </ContextMenuContent>
  );
}

function LinkItem({
  icon: Icon,
  onSelect,
  testID,
  children,
}: {
  icon: ReturnType<typeof withUnistyles<LucideIcon, object>>;
  onSelect: () => void;
  testID: string;
  children: string;
}): ReactElement {
  const leading = useMemo(() => <Icon size={ICON_SIZE.sm} uniProps={mutedIconMapping} />, [Icon]);
  return (
    <ContextMenuItem leading={leading} onSelect={onSelect} testID={testID}>
      {children}
    </ContextMenuItem>
  );
}
