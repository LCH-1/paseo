import { useCallback, useMemo } from "react";
import { PressHighlight as Pressable } from "@/components/ui/press-highlight";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { getProjectWindowScope } from "@/project-window/state";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import FoldVertical from "lucide-react-native/icons/fold-vertical";
import UnfoldVertical from "lucide-react-native/icons/unfold-vertical";
import type { Theme } from "@/styles/theme";
import { sectionActionSlot } from "@/components/sidebar/sidebar-metrics";
import { SidebarSectionHeader } from "@/components/sidebar/sidebar-section-header";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useSidebarCollapsedSectionsStore } from "@/stores/sidebar-collapsed-sections-store";
import {
  areHostGroupsCollapsed,
  toggleHostGroupsCollapsed,
} from "@/stores/sidebar-collapsed-sections-store/state";

const FoldIcon = withUnistyles(FoldVertical);
const UnfoldIcon = withUnistyles(UnfoldVertical);
const muted = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const noHosts: readonly string[] = [];

export function WorkspacesSectionHeader({
  ruled,
  peek,
  hostKeys = noHosts,
}: {
  ruled: boolean;
  peek: boolean;
  hostKeys?: readonly string[];
}) {
  const { t } = useTranslation();
  const collapsed = useSidebarCollapsedSectionsStore((state) => state.collapsedWorkspaces);
  const toggle = useSidebarCollapsedSectionsStore((state) => state.toggleWorkspacesCollapsed);
  const folded = useSidebarCollapsedSectionsStore((state) =>
    areHostGroupsCollapsed(state, hostKeys),
  );
  const Icon = folded ? UnfoldIcon : FoldIcon;
  const label = hostKeys.length
    ? t(folded ? "sidebar.display.expandHosts" : "sidebar.display.collapseHosts")
    : t(folded ? "sidebar.display.grouping.expandAll" : "sidebar.display.grouping.collapseAll");
  const onPress = useCallback(
    () =>
      useSidebarCollapsedSectionsStore.setState((state) =>
        toggleHostGroupsCollapsed(state, hostKeys),
      ),
    [hostKeys],
  );
  const action = useMemo(
    () => (
      <Tooltip delayDuration={300}>
        <TooltipTrigger asChild>
          <Pressable
            style={styles.railSlot}
            hitSlop={4}
            accessibilityRole="button"
            accessibilityLabel={label}
            testID="sidebar-collapse-all-hosts"
            onPress={onPress}
          >
            <Icon size={16} uniProps={muted} />
          </Pressable>
        </TooltipTrigger>
        <TooltipContent side="bottom" align="center" offset={8}>
          <Text style={styles.tooltipText}>{label}</Text>
        </TooltipContent>
      </Tooltip>
    ),
    [Icon, label, onPress],
  );
  if (getProjectWindowScope()) {
    return (
      <View testID="sidebar-project-window-fold-controls" style={styles.projectActions}>
        {action}
      </View>
    );
  }
  return (
    <SidebarSectionHeader
      title="Workspaces"
      collapsed={collapsed}
      onToggle={toggle}
      ruled={ruled}
      showRule={false}
      peek={peek}
      testID="sidebar-workspaces-section-header"
      actions={action}
    />
  );
}

const styles = StyleSheet.create((theme) => ({
  projectActions: { alignItems: "flex-end", paddingRight: theme.spacing[2] },
  railSlot: {
    ...sectionActionSlot({ touch: 40, pointer: 28 }),
    height: 28,
    justifyContent: "center",
  },
  tooltipText: {
    fontSize: theme.fontSize.base,
    color: theme.colors.popoverForeground,
  },
}));
