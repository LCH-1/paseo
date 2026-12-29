import { useCallback, useContext, useMemo, type PropsWithChildren } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import Check from "lucide-react-native/icons/check";
import MoreVertical from "lucide-react-native/icons/ellipsis-vertical";
import { TAB_GROUP_COLORS, type TabGroupColor } from "@/workspace-tabs/tab-group-colors";
import { DensityIcon } from "@/components/ui/density-icon";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  type MenuPageDefinition,
} from "@/components/ui/dropdown-menu";
import { FormTextInput } from "@/components/ui/form-field";
import { PressHighlight } from "@/components/ui/press-highlight";
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "@/components/ui/context-menu";
import { SidebarSectionHeader } from "./sidebar-section-header";
import {
  EMPTY_WORKSPACE_GROUPS,
  useSidebarWorkspaceGroups,
  type SidebarWorkspaceGroup,
} from "./sidebar-workspace-groups";
import {
  SidebarWorkspaceSelectionContext,
  sidebarWorkspaceSelectionTargets,
} from "./sidebar-workspace-selection";

export const WORKSPACE_GROUP_PAGE_ID = "sidebar-workspace-groups";
const groupColors = Object.keys(TAB_GROUP_COLORS) as TabGroupColor[];

function WorkspaceGroupPicker({
  projectKey,
  workspaceKey,
}: {
  projectKey: string;
  workspaceKey: string;
}) {
  const { t } = useTranslation();
  const scope = useContext(SidebarWorkspaceSelectionContext);
  const groups = useSidebarWorkspaceGroups(
    (state) => state.projects[projectKey] ?? EMPTY_WORKSPACE_GROUPS,
  );
  const targets = sidebarWorkspaceSelectionTargets(scope, workspaceKey);
  const currentGroup = groups.find((group) =>
    targets.every((key) => group.workspaceKeys.includes(key)),
  );
  const hasGroupedTarget = groups.some((group) =>
    targets.some((key) => group.workspaceKeys.includes(key)),
  );
  const create = useCallback(() => {
    const { projects, createMany } = useSidebarWorkspaceGroups.getState();
    const names = new Set(projects[projectKey]?.map((group) => group.name));
    let number = 1;
    while (names.has(t("sidebar.workspaceGroups.defaultName", { number }))) number += 1;
    createMany(
      projectKey,
      sidebarWorkspaceSelectionTargets(scope, workspaceKey),
      t("sidebar.workspaceGroups.defaultName", { number }),
    );
  }, [projectKey, scope, t, workspaceKey]);
  const unassign = useCallback(() => {
    useSidebarWorkspaceGroups
      .getState()
      .assignMany(projectKey, sidebarWorkspaceSelectionTargets(scope, workspaceKey), null);
  }, [projectKey, scope, workspaceKey]);

  return (
    <>
      <DropdownMenuItem testID="sidebar-workspace-group-create" onSelect={create}>
        {t("sidebar.workspaceGroups.create")}
      </DropdownMenuItem>
      {groups.map((group) => (
        <WorkspaceGroupOption
          key={group.id}
          projectKey={projectKey}
          workspaceKey={workspaceKey}
          group={group}
          selected={group.id === currentGroup?.id}
        />
      ))}
      {hasGroupedTarget ? (
        <DropdownMenuItem testID="sidebar-workspace-group-unassign" onSelect={unassign}>
          {t("sidebar.workspaceGroups.unassign")}
        </DropdownMenuItem>
      ) : null}
    </>
  );
}

function WorkspaceGroupOption({
  projectKey,
  workspaceKey,
  group,
  selected,
}: {
  projectKey: string;
  workspaceKey: string;
  group: SidebarWorkspaceGroup;
  selected: boolean;
}) {
  const scope = useContext(SidebarWorkspaceSelectionContext);
  const select = useCallback(() => {
    useSidebarWorkspaceGroups
      .getState()
      .assignMany(projectKey, sidebarWorkspaceSelectionTargets(scope, workspaceKey), group.id);
  }, [group.id, projectKey, scope, workspaceKey]);
  return (
    <DropdownMenuItem
      testID={`sidebar-workspace-group-assign-${group.id}`}
      selected={selected}
      onSelect={select}
    >
      {group.name}
    </DropdownMenuItem>
  );
}

export function useSidebarWorkspaceGroupPages(
  workspaceKey: string,
): readonly MenuPageDefinition[] | undefined {
  const projectKey = useContext(SidebarWorkspaceSelectionContext)?.projectKey;
  const { t } = useTranslation();
  return useMemo(
    () =>
      !projectKey
        ? undefined
        : [
            {
              id: WORKSPACE_GROUP_PAGE_ID,
              title: t("sidebar.workspaceGroups.title"),
              content: <WorkspaceGroupPicker projectKey={projectKey} workspaceKey={workspaceKey} />,
            },
          ],
    [projectKey, t, workspaceKey],
  );
}

export function SidebarWorkspaceGroupSection({
  projectKey,
  group,
  children,
  dropHighlighted,
}: PropsWithChildren<{
  projectKey: string;
  group: SidebarWorkspaceGroup;
  dropHighlighted?: boolean;
}>) {
  const { t } = useTranslation();
  const update = useSidebarWorkspaceGroups((state) => state.update);
  const toggle = useCallback(() => {
    update(projectKey, group.id, { collapsed: !group.collapsed });
  }, [group.collapsed, group.id, projectKey, update]);
  const color = TAB_GROUP_COLORS[group.color ?? "grey"];
  const groupStyle = useMemo(
    () => [
      styles.section,
      { borderLeftColor: color },
      dropHighlighted ? { backgroundColor: color + "30" } : undefined,
    ],
    [color, dropHighlighted],
  );
  const dropData = useMemo(() => ({ sidebarWorkspaceDropGroup: group.id }), [group.id]);
  const menuTestId = `sidebar-workspace-group-options-${group.id}`;
  const actions = useMemo(
    () => (
      <DropdownMenu compactMode="sheet">
        <DropdownMenuTrigger
          accessibilityLabel={t("sidebar.workspaceGroups.menu", { name: group.name })}
          testID={`sidebar-workspace-group-menu-${group.id}`}
          style={styles.menuTrigger}
        >
          <DensityIcon icon={MoreVertical} size="sm" color="foregroundMuted" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" width={248} testID={menuTestId}>
          <WorkspaceGroupMenu projectKey={projectKey} group={group} />
        </DropdownMenuContent>
      </DropdownMenu>
    ),
    [group, menuTestId, projectKey, t],
  );

  return (
    <View role="group" accessibilityLabel={group.name} style={groupStyle} dataSet={dropData}>
      <ContextMenu>
        <ContextMenuTrigger contextOnly>
          <SidebarSectionHeader
            title={group.name}
            collapsed={group.collapsed}
            onToggle={toggle}
            ruled={false}
            testID={`sidebar-workspace-group-${group.id}`}
            actions={actions}
          />
        </ContextMenuTrigger>
        <ContextMenuContent width={248} testID={menuTestId}>
          <WorkspaceGroupMenu projectKey={projectKey} group={group} />
        </ContextMenuContent>
      </ContextMenu>
      {group.collapsed ? null : <View style={styles.rows}>{children}</View>}
    </View>
  );
}

function WorkspaceGroupMenu({
  projectKey,
  group,
}: {
  projectKey: string;
  group: SidebarWorkspaceGroup;
}) {
  const { t } = useTranslation();
  const rename = useCallback(
    (value: string) => {
      const name = value.trim();
      if (name && name !== group.name)
        useSidebarWorkspaceGroups.getState().update(projectKey, group.id, { name });
    },
    [group.id, group.name, projectKey],
  );
  const ungroup = useCallback(
    () => useSidebarWorkspaceGroups.getState().remove(projectKey, group.id),
    [group.id, projectKey],
  );
  return (
    <>
      <FormTextInput
        accessibilityLabel={t("sidebar.workspaceGroups.name")}
        testID={`sidebar-workspace-group-name-${group.id}`}
        initialValue={group.name}
        onChangeText={rename}
        style={styles.nameInput}
      />
      <View style={styles.palette}>
        {groupColors.map((color) => (
          <WorkspaceGroupColor key={color} group={group} projectKey={projectKey} color={color} />
        ))}
      </View>
      <DropdownMenuItem testID={`sidebar-workspace-group-remove-${group.id}`} onSelect={ungroup}>
        {t("sidebar.workspaceGroups.remove")}
      </DropdownMenuItem>
    </>
  );
}

function WorkspaceGroupColor({
  group,
  projectKey,
  color,
}: {
  group: SidebarWorkspaceGroup;
  projectKey: string;
  color: TabGroupColor;
}) {
  const { t } = useTranslation();
  const selected = (group.color ?? "grey") === color;
  const accessibilityState = useMemo(() => ({ selected }), [selected]);
  const style = useMemo(
    () => [styles.swatch, { backgroundColor: TAB_GROUP_COLORS[color] }],
    [color],
  );
  const choose = useCallback(
    () => useSidebarWorkspaceGroups.getState().update(projectKey, group.id, { color }),
    [color, group.id, projectKey],
  );
  return (
    <PressHighlight
      style={style}
      accessibilityRole="button"
      accessibilityState={accessibilityState}
      accessibilityLabel={`${t("sidebar.workspaceGroups.title")} · ${color}`}
      testID={`sidebar-workspace-group-color-${color}`}
      onPress={choose}
    >
      {selected ? <Check size={13} color="#202124" /> : null}
    </PressHighlight>
  );
}

const styles = StyleSheet.create((theme) => ({
  section: {
    marginLeft: theme.spacing[3],
    borderLeftWidth: 2,
    borderRadius: theme.borderRadius.sm,
  },
  rows: { paddingLeft: theme.spacing[2] },
  menuTrigger: { padding: theme.spacing[1] },
  nameInput: {
    margin: theme.spacing[2],
    padding: theme.spacing[2],
    color: theme.colors.foreground,
    backgroundColor: theme.colors.surface2,
    borderRadius: theme.borderRadius.sm,
  },
  palette: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: theme.spacing[1],
    paddingHorizontal: theme.spacing[2],
    paddingBottom: theme.spacing[2],
  },
  swatch: {
    width: 20,
    height: 20,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
}));
