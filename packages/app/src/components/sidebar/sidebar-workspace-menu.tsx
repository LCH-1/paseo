import {
  useCallback,
  useMemo,
  type ComponentProps,
  type PropsWithChildren,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { Text, type GestureResponderEvent, type PressableStateCallbackType } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import Copy from "lucide-react-native/icons/copy";
import { useCopyAgentId } from "@/hooks/use-workspace-clipboard-actions";
import { useSidebarWorkspaceAgentField } from "./use-sidebar-workspace-agent";
import Folder from "lucide-react-native/icons/folder";
import {
  WORKSPACE_GROUP_PAGE_ID,
  useSidebarWorkspaceGroupPages,
} from "./sidebar-workspace-group-controls";
import Archive from "lucide-react-native/icons/archive";
import CircleCheck from "lucide-react-native/icons/circle-check";
import MoreVertical from "lucide-react-native/icons/ellipsis-vertical";
import Pencil from "lucide-react-native/icons/pencil";
import PinOff from "lucide-react-native/icons/pin-off";
import { PressHighlight } from "@/components/ui/press-highlight";
import { isWeb } from "@/constants/platform";
import { getForgePresentation, normalizeForge } from "@/git/forge";
import type { SidebarWorkspaceEntry } from "@/hooks/use-sidebar-workspaces-list";
import { useAppSettings } from "@/hooks/use-settings";
import { densityIconProps } from "@/styles/density";
import type { Theme } from "@/styles/theme";
import type { ShortcutKey } from "@/utils/format-shortcut";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
  useDesktopContextMenu,
} from "@/components/ui/context-menu";
import { Shortcut } from "@/components/ui/shortcut";
import { OpenInFileManagerMenuItem } from "@/workspace/open-in-file-manager/menu-item";
import { resolveSidebarWorkspaceAccessibilityLabel } from "@/components/sidebar/sidebar-workspace-title";
import { bySizing } from "@/components/ui/control-geometry";
import { trailingRailMargin } from "@/components/sidebar/sidebar-metrics";
import {
  workspaceServiceLabelKey,
  type WorkspaceServiceSummary,
} from "@/components/sidebar/workspace-meta-row";

const foregroundColorMapping = (theme: Theme) => ({
  color: theme.colors.foreground,
});
const foregroundMutedColorMapping = (theme: Theme) => ({
  color: theme.colors.foregroundMuted,
});

const ThemedMoreVertical = withUnistyles(MoreVertical);
/** Larger on touch so the kebab is an easy tap target. */
const KEBAB_BOX = { touch: 32, pointer: 18 };
/** Trimmed top slop prevents overlap with the touch project '+' button immediately above. */
const KEBAB_HIT_SLOP = { top: 4, bottom: 8, left: 8, right: 8 } as const;
const ThemedCopy = withUnistyles(Copy);
const copyLeadingIcon = <ThemedCopy size={14} uniProps={foregroundMutedColorMapping} />;
const ThemedFolder = withUnistyles(Folder);
const groupLeadingIcon = <ThemedFolder size={14} uniProps={foregroundMutedColorMapping} />;
const ThemedArchive = withUnistyles(Archive);
const ThemedPencil = withUnistyles(Pencil);
const ThemedCircleCheck = withUnistyles(CircleCheck);
const ThemedPinOff = withUnistyles(PinOff);

const renameLeadingIcon = <ThemedPencil size={14} uniProps={foregroundMutedColorMapping} />;
const markAsReadLeadingIcon = (
  <ThemedCircleCheck size={14} uniProps={foregroundMutedColorMapping} />
);
const archiveLeadingIcon = <ThemedArchive size={14} uniProps={foregroundMutedColorMapping} />;
const unpinLeadingIcon = <ThemedPinOff size={14} uniProps={foregroundMutedColorMapping} />;

/** Pointer-only, so it is always the kebab's pointer size. */
const ARCHIVE_BUTTON_SIZE = 18;
/** Keeps a press aimed at the kebab from landing on the one-click archive. */
const ARCHIVE_BUTTON_KEBAB_GAP = 8;
/** The width the archive button and its gap take up left of the kebab. */
export const ARCHIVE_BUTTON_FOOTPRINT = ARCHIVE_BUTTON_SIZE + ARCHIVE_BUTTON_KEBAB_GAP;

const triggerIconProps = densityIconProps("sm", foregroundMutedColorMapping);
const triggerIconHoveredProps = densityIconProps("sm", foregroundColorMapping);

function renderTriggerIcon({ hovered }: { hovered?: boolean }) {
  return <ThemedMoreVertical uniProps={hovered ? triggerIconHoveredProps : triggerIconProps} />;
}

function renderArchiveIcon({ hovered }: PressableStateCallbackType & { hovered?: boolean }) {
  return <ThemedArchive uniProps={hovered ? triggerIconHoveredProps : triggerIconProps} />;
}

/** One-click archive beside the kebab, for pointer rows that reveal it on hover. */
export function SidebarWorkspaceArchiveButton({
  workspaceKey,
  onArchive,
}: {
  workspaceKey: string;
  onArchive: () => void;
}) {
  const { t } = useTranslation();
  return (
    <PressHighlight
      hitSlop={4}
      style={archiveButtonStyle}
      onPress={onArchive}
      accessibilityRole={isWeb ? undefined : "button"}
      accessibilityLabel={t("sidebar.workspace.actions.archiveWorkspace")}
      testID={`sidebar-workspace-archive-button-${workspaceKey}`}
    >
      {renderArchiveIcon}
    </PressHighlight>
  );
}

export interface SidebarWorkspaceMenuProps {
  workspaceKey: string;
  serverId: string;
  workspaceId: string;
  onRename?: () => void;
  onMarkAsRead?: () => void;
  onArchive: () => void;
  archiveLabel?: string;
  archiveStatus?: "idle" | "pending" | "success";
  archivePendingLabel?: string;
  archiveShortcutKeys?: ShortcutKey[][] | null;
  isPinned?: boolean;
  onTogglePin?: () => void;
  openInFileManagerPath?: string | null;
  /**
   * Lifted so the row that reveals the kebab can keep it mounted while its menu is up. See
   * `useOpenKebabMenuVisibility`.
   */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

interface SidebarWorkspaceMenuItemsProps extends Omit<
  SidebarWorkspaceMenuProps,
  "onArchive" | "open" | "onOpenChange"
> {
  onArchive?: () => void;
}

type MenuSurface = "context" | "dropdown";

function WorkspaceMenuItem({
  surface,
  children,
  ...props
}: PropsWithChildren<
  Omit<ComponentProps<typeof DropdownMenuItem>, "children"> & {
    surface: MenuSurface;
  }
>) {
  if (surface === "context") {
    return <ContextMenuItem {...props}>{children}</ContextMenuItem>;
  }
  return <DropdownMenuItem {...props}>{children}</DropdownMenuItem>;
}

// Only subscribe to the conversation while its menu is mounted.
function CopyAgentIdMenuItem({
  surface,
  workspaceKey,
  serverId,
  workspaceId,
}: Pick<SidebarWorkspaceMenuProps, "workspaceKey" | "serverId" | "workspaceId"> & {
  surface: MenuSurface;
}) {
  const { t } = useTranslation();
  const agentId = useSidebarWorkspaceAgentField(serverId, workspaceId, "id");
  const copyAgentId = useCopyAgentId();
  const onSelect = useCallback(() => {
    if (agentId) void copyAgentId(agentId);
  }, [agentId, copyAgentId]);
  const hint = useMemo(
    () => (agentId ? <Text style={styles.agentIdHint}>{agentId.slice(0, 7)}</Text> : null),
    [agentId],
  );
  if (!agentId) return null;
  return (
    <WorkspaceMenuItem
      surface={surface}
      testID={`sidebar-workspace-menu-copy-agent-id-${workspaceKey}`}
      leading={copyLeadingIcon}
      trailing={hint}
      onSelect={onSelect}
    >
      {t("workspace.tabs.menu.copyAgentId")}
    </WorkspaceMenuItem>
  );
}

function SidebarWorkspaceMenuItems({
  surface,
  allowGroups,
  workspaceKey,
  serverId,
  workspaceId,
  onRename,
  onMarkAsRead,
  onArchive,
  archiveLabel,
  archiveStatus,
  archivePendingLabel,
  archiveShortcutKeys,
  isPinned,
  onTogglePin,
  openInFileManagerPath,
}: SidebarWorkspaceMenuItemsProps & { surface: MenuSurface; allowGroups: boolean }): ReactNode {
  const { t } = useTranslation();
  const archiveTrailing = useMemo(
    () => (archiveShortcutKeys ? <Shortcut chord={archiveShortcutKeys} /> : null),
    [archiveShortcutKeys],
  );

  return (
    <>
      <CopyAgentIdMenuItem
        surface={surface}
        workspaceKey={workspaceKey}
        serverId={serverId}
        workspaceId={workspaceId}
      />
      {onRename ? (
        <WorkspaceMenuItem
          surface={surface}
          testID={`sidebar-workspace-menu-rename-${workspaceKey}`}
          leading={renameLeadingIcon}
          onSelect={onRename}
        >
          {t("sidebar.workspace.actions.rename")}
        </WorkspaceMenuItem>
      ) : null}
      {onMarkAsRead ? (
        <WorkspaceMenuItem
          surface={surface}
          testID={`sidebar-workspace-menu-mark-as-read-${workspaceKey}`}
          leading={markAsReadLeadingIcon}
          onSelect={onMarkAsRead}
        >
          {t("sidebar.workspace.actions.markAsRead")}
        </WorkspaceMenuItem>
      ) : null}
      {onTogglePin && isPinned ? (
        <WorkspaceMenuItem
          surface={surface}
          testID={`sidebar-workspace-menu-unpin-${workspaceKey}`}
          leading={unpinLeadingIcon}
          onSelect={onTogglePin}
        >
          {t("sidebar.workspace.actions.unpin")}
        </WorkspaceMenuItem>
      ) : null}
      {allowGroups ? (
        <DropdownMenuSubTrigger
          id={WORKSPACE_GROUP_PAGE_ID}
          leading={groupLeadingIcon}
          testID={`sidebar-workspace-menu-group-${workspaceKey}`}
        >
          {t("sidebar.workspaceGroups.title")}
        </DropdownMenuSubTrigger>
      ) : null}
      <OpenInFileManagerMenuItem
        serverId={serverId}
        surface={surface}
        path={openInFileManagerPath}
        testID={`sidebar-workspace-menu-open-folder-${workspaceKey}`}
      />
      {onArchive ? (
        <WorkspaceMenuItem
          surface={surface}
          testID={`sidebar-workspace-menu-archive-${workspaceKey}`}
          leading={archiveLeadingIcon}
          trailing={archiveTrailing}
          status={archiveStatus}
          pendingLabel={archivePendingLabel}
          onSelect={onArchive}
        >
          {archiveLabel ?? t("sidebar.workspace.actions.archive")}
        </WorkspaceMenuItem>
      ) : null}
    </>
  );
}

export function SidebarWorkspaceMenu({
  workspaceKey,
  serverId,
  workspaceId,
  onRename,
  onMarkAsRead,
  onArchive,
  archiveLabel,
  archiveStatus,
  archivePendingLabel,
  archiveShortcutKeys,
  isPinned,
  onTogglePin,
  openInFileManagerPath,
  open,
  onOpenChange,
}: SidebarWorkspaceMenuProps) {
  const pages = useSidebarWorkspaceGroupPages(workspaceKey);
  const { t } = useTranslation();
  return (
    <DropdownMenu compactMode="sheet" open={open} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger
        hitSlop={KEBAB_HIT_SLOP}
        style={triggerStyle}
        accessibilityRole={isWeb ? undefined : "button"}
        accessibilityLabel={t("sidebar.workspace.actions.menu")}
        testID={`sidebar-workspace-kebab-${workspaceKey}`}
      >
        {renderTriggerIcon}
      </DropdownMenuTrigger>
      <DropdownMenuContent
        pages={pages}
        align="end"
        width={260}
        sheetTitle={t("sidebar.workspace.actions.menu")}
      >
        <SidebarWorkspaceMenuItems
          allowGroups={!!pages}
          surface="dropdown"
          workspaceKey={workspaceKey}
          serverId={serverId}
          workspaceId={workspaceId}
          onRename={onRename}
          onMarkAsRead={onMarkAsRead}
          onArchive={onArchive}
          archiveLabel={archiveLabel}
          archiveStatus={archiveStatus}
          archivePendingLabel={archivePendingLabel}
          archiveShortcutKeys={archiveShortcutKeys}
          isPinned={isPinned}
          onTogglePin={onTogglePin}
          openInFileManagerPath={openInFileManagerPath}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

type ContextTriggerProps = Omit<
  ComponentProps<typeof ContextMenuTrigger>,
  "children" | "enabledOnMobile" | "highlightStyle"
>;

export function SidebarWorkspaceContextMenu({
  children,
  contextMenuOpen,
  onContextMenuOpenChange,
  workspace,
  leadingProjectName,
  hostBadgeLabel,
  serviceSummary,
  workspaceKey,
  onRename,
  onMarkAsRead,
  onArchive,
  archiveLabel,
  archiveStatus,
  archivePendingLabel,
  archiveShortcutKeys,
  isPinned,
  onTogglePin,
  openInFileManagerPath,
  accessibilityLabel,
  highlightStyle,
  ...triggerProps
}: PropsWithChildren<
  Omit<SidebarWorkspaceMenuItemsProps, "serverId" | "workspaceId"> &
    ContextTriggerProps & {
      contextMenuOpen: boolean;
      onContextMenuOpenChange: (open: boolean) => void;
      workspace: SidebarWorkspaceEntry;
      leadingProjectName?: string | null;
      hostBadgeLabel?: string | null;
      serviceSummary?: WorkspaceServiceSummary | null;
      highlightStyle: ComponentProps<typeof ContextMenuTrigger>["highlightStyle"];
    }
>) {
  const {
    settings: { workspaceTitleSource },
  } = useAppSettings();
  const { t } = useTranslation();
  const pullRequestLabel = workspace.prHint
    ? t("workspace.git.pr.accessibility.pullRequest", {
        number: workspace.prHint.number,
        context: getForgePresentation(normalizeForge(workspace.prHint.forge)).changeRequestContext,
      })
    : null;
  const rowAccessibilityLabel = resolveSidebarWorkspaceAccessibilityLabel({
    workspace,
    workspaceTitleSource,
    leadingProjectName,
    hostBadgeLabel,
    pullRequestLabel,
    serviceLabel: serviceSummary
      ? t(workspaceServiceLabelKey(serviceSummary), {
          name: serviceSummary.name,
        })
      : null,
    t,
  });
  const desktopMenu = useDesktopContextMenu();
  const pages = useSidebarWorkspaceGroupPages(workspaceKey);
  const checkboxSpaceKeyProps = useMemo(() => {
    if (!isWeb || triggerProps.accessibilityRole !== "checkbox" || !triggerProps.onPress) {
      return {};
    }
    const onPress = triggerProps.onPress;
    return {
      // React Native Web's Pressable activates Space only for role="button", not checkbox.
      onKeyDown: (event: {
        key?: string;
        repeat?: boolean;
        target?: unknown;
        currentTarget?: unknown;
        preventDefault?: () => void;
      }) => {
        if (triggerProps.disabled) return;
        if (event.target !== event.currentTarget) return;
        if (event.key === " " || event.key === "Spacebar") {
          event.preventDefault?.();
          if (!event.repeat) {
            onPress(event as unknown as GestureResponderEvent);
          }
        }
      },
    };
  }, [triggerProps.accessibilityRole, triggerProps.disabled, triggerProps.onPress]);

  return (
    <ContextMenu
      open={contextMenuOpen}
      onOpenChange={onContextMenuOpenChange}
      enabledOnMobile={false}
    >
      <ContextMenuTrigger
        {...triggerProps}
        {...checkboxSpaceKeyProps}
        accessibilityLabel={accessibilityLabel ?? rowAccessibilityLabel}
        highlightStyle={highlightStyle}
      >
        {children}
      </ContextMenuTrigger>
      {desktopMenu ? (
        <ContextMenuContent
          pages={pages}
          align="start"
          width={260}
          testID={`sidebar-workspace-context-menu-${workspaceKey}`}
        >
          <SidebarWorkspaceMenuItems
            allowGroups={!!pages}
            surface="context"
            workspaceKey={workspaceKey}
            serverId={workspace.serverId}
            workspaceId={workspace.workspaceId}
            onRename={onRename}
            onMarkAsRead={onMarkAsRead}
            onArchive={onArchive}
            archiveLabel={archiveLabel}
            archiveStatus={archiveStatus}
            archivePendingLabel={archivePendingLabel}
            archiveShortcutKeys={archiveShortcutKeys}
            isPinned={isPinned}
            onTogglePin={onTogglePin}
            openInFileManagerPath={openInFileManagerPath}
          />
        </ContextMenuContent>
      ) : null}
    </ContextMenu>
  );
}

function triggerStyle({ hovered = false }: PressableStateCallbackType & { hovered?: boolean }) {
  return [styles.trigger, hovered && styles.triggerHovered];
}

function archiveButtonStyle({
  hovered = false,
}: PressableStateCallbackType & { hovered?: boolean }) {
  return [styles.archiveButton, hovered && styles.triggerHovered];
}

const styles = StyleSheet.create((theme) => ({
  agentIdHint: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  trigger: {
    width: bySizing(KEBAB_BOX),
    height: bySizing(KEBAB_BOX),
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 4,
    // Center the touch box on the 20px title line it is anchored to.
    marginTop: bySizing({ touch: -6, pointer: 0 }),
    // The padded hit box grows out from the dots, which sit on the trailing glyph rail.
    marginRight: trailingRailMargin(KEBAB_BOX),
  },
  triggerHovered: {
    backgroundColor: theme.colors.interactionHighlight,
  },
  // The kebab's box without its offsets: the archive glyph fills its view box, so it needs
  // none of the nudging the three dots do.
  archiveButton: {
    width: ARCHIVE_BUTTON_SIZE,
    height: ARCHIVE_BUTTON_SIZE,
    marginRight: ARCHIVE_BUTTON_KEBAB_GAP,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 4,
  },
}));
