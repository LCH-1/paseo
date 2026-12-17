import { router, usePathname } from "expo-router";
import { History, SlidersHorizontal } from "lucide-react-native";
import { useCallback, useMemo, useRef, type ComponentType, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { View, type StyleProp, type ViewStyle } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { titlebarDragSurfaceStyle } from "@/components/desktop/titlebar-drag-region";
import { SidebarHeaderRow } from "@/components/sidebar/sidebar-header-row";
import { isNative } from "@/constants/platform";
import { getIsElectronRuntime } from "@/constants/layout";
import { PluginSidebarItem } from "@/plugins/sidebar-items";
import { builtinSidebarNavLabelKey, type BuiltinSidebarNavId } from "@/sidebar-nav/model";
import { useSidebarNavItems } from "@/sidebar-nav/use-sidebar-nav-items";
import { buildSettingsSectionRoute, buildSessionsRoute } from "@/utils/host-routes";

interface SidebarNavRowProps {
  onBeforeNavigate?: () => void;
}

interface SidebarNavRowsProps extends SidebarNavRowProps {
  /** Style for the group wrapper, which the sidebar owns. */
  style?: StyleProp<ViewStyle>;
  /** Sits to the right of the first row, which shrinks to make room. */
  firstRowTrailing?: ReactNode;
  reserveWindowDragSpace?: boolean;
}

/** The top-level items the user keeps visible, in display order. */
export function useVisibleSidebarNavItems() {
  const { items } = useSidebarNavItems("header");
  return useMemo(() => items.filter((item) => item.visible), [items]);
}

/**
 * Top-level sidebar navigation, ordered and filtered by the user's
 * `sidebarNavItems` preference. Renders nothing — not even the bordered group
 * wrapper — when every item is hidden and there is no `firstRowTrailing`.
 */
export function SidebarNavRows({
  style,
  onBeforeNavigate,
  firstRowTrailing,
  reserveWindowDragSpace = false,
}: SidebarNavRowsProps) {
  const visibleItems = useVisibleSidebarNavItems();
  const groupRef = useRef<View | null>(null);
  const canDragWindow = reserveWindowDragSpace && !isNative && getIsElectronRuntime();

  if (visibleItems.length === 0 && !firstRowTrailing) return null;

  const [firstRow, ...restRows] = visibleItems.map((item) => {
    if (item.kind === "plugin") {
      return (
        <PluginSidebarItem
          key={item.key}
          group={item.group}
          section="header"
          fallbackAnchorRef={groupRef}
          onBeforeNavigate={onBeforeNavigate}
        />
      );
    }
    const Row = BUILTIN_ROWS[item.id];
    if (!canDragWindow) return <Row key={item.key} onBeforeNavigate={onBeforeNavigate} />;
    return (
      <View key={item.key} style={styles.row}>
        <View style={styles.rowItem}>
          <Row onBeforeNavigate={onBeforeNavigate} />
        </View>
        <View style={styles.dragSpace}>
          <div
            aria-hidden="true"
            data-testid={`sidebar-${item.id}-window-drag`}
            style={WINDOW_DRAG_STYLE}
          />
        </View>
      </View>
    );
  });

  return (
    <View ref={groupRef} collapsable={false} style={style}>
      {firstRowTrailing ? (
        <View style={styles.row}>
          <View style={styles.rowItem}>{firstRow}</View>
          {firstRowTrailing}
        </View>
      ) : (
        firstRow
      )}
      {restRows}
    </View>
  );
}

function SidebarHistoryRow({ onBeforeNavigate }: SidebarNavRowProps) {
  const { t } = useTranslation();
  const pathname = usePathname();
  const handlePress = useCallback(() => {
    onBeforeNavigate?.();
    router.push(buildSessionsRoute());
  }, [onBeforeNavigate]);

  return (
    <SidebarHeaderRow
      icon={History}
      label={t(builtinSidebarNavLabelKey("history"))}
      onPress={handlePress}
      isActive={pathname.includes("/sessions")}
      testID="sidebar-sessions"
      variant="compact"
    />
  );
}

function SidebarSessionSettingsRow({ onBeforeNavigate }: SidebarNavRowProps) {
  const { t } = useTranslation();
  const pathname = usePathname();
  const handlePress = useCallback(() => {
    onBeforeNavigate?.();
    router.push(buildSettingsSectionRoute("session"));
  }, [onBeforeNavigate]);

  return (
    <SidebarHeaderRow
      icon={SlidersHorizontal}
      label={t(builtinSidebarNavLabelKey("session-settings"))}
      onPress={handlePress}
      isActive={pathname === buildSettingsSectionRoute("session")}
      testID="sidebar-session-settings"
      variant="compact"
    />
  );
}

const BUILTIN_ROWS: Record<BuiltinSidebarNavId, ComponentType<SidebarNavRowProps>> = {
  history: SidebarHistoryRow,
  "session-settings": SidebarSessionSettingsRow,
};

const WINDOW_DRAG_STYLE = { ...titlebarDragSurfaceStyle, flex: 1 };

const styles = StyleSheet.create({
  row: {
    flexDirection: "row",
    alignItems: "center",
  },
  rowItem: {
    flex: 1,
    minWidth: 0,
  },
  dragSpace: {
    width: "26%",
    minWidth: 36,
    maxWidth: 96,
    alignSelf: "stretch",
  },
});
