import { Fragment, useCallback, useMemo, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { PressHighlight } from "@/components/ui/press-highlight";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import Copy from "lucide-react-native/icons/copy";
import Ellipsis from "lucide-react-native/icons/ellipsis";
import Pencil from "lucide-react-native/icons/pencil";
import RotateCw from "lucide-react-native/icons/rotate-cw";
import X from "lucide-react-native/icons/x";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { FilePanelOpenWithMenu } from "@/file-panels";
import type { WorkspaceTabMenuEntry } from "@/screens/workspace/workspace-tab-menu";
import type { Theme } from "@/styles/theme";

const ThemedEllipsis = withUnistyles(Ellipsis);
const ThemedCopy = withUnistyles(Copy);
const ThemedRotateCw = withUnistyles(RotateCw);
const ThemedPencil = withUnistyles(Pencil);
const ThemedX = withUnistyles(X);

const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

function mobileTabMenuTriggerStyle({ open, pressed }: { open?: boolean; pressed?: boolean }) {
  return [
    styles.mobileTabMenuTrigger,
    (Boolean(open) || Boolean(pressed)) && styles.mobileTabMenuTriggerActive,
  ];
}

function MobileTabDropdownMenuItem({
  entry,
}: {
  entry: Extract<WorkspaceTabMenuEntry, { kind: "item" }>;
}) {
  const leading = useMemo(() => {
    switch (entry.icon) {
      case "copy":
        return <ThemedCopy size={16} uniProps={mutedColorMapping} />;
      case "rotate-cw":
        return <ThemedRotateCw size={16} uniProps={mutedColorMapping} />;
      case "pencil":
        return <ThemedPencil size={16} uniProps={mutedColorMapping} />;
      default:
        return undefined;
    }
  }, [entry.icon]);
  const trailing = useMemo(
    () => (entry.hint ? <Text style={styles.menuItemHint}>{entry.hint}</Text> : undefined),
    [entry.hint],
  );
  return (
    <DropdownMenuItem
      testID={entry.testID}
      disabled={entry.disabled}
      destructive={entry.destructive}
      onSelect={entry.onSelect}
      tooltip={entry.tooltip}
      leading={leading}
      trailing={trailing}
    >
      {entry.label}
    </DropdownMenuItem>
  );
}

export function MobileTabTrailingAccessory({
  tabId,
  onCloseTab,
  menuTestIDBase,
  presentationLabel,
  menuEntries,
  openWith,
  fileMenu,
}: {
  tabId: string;
  onCloseTab: (tabId: string) => Promise<void> | void;
  menuTestIDBase: string;
  presentationLabel: string;
  menuEntries: WorkspaceTabMenuEntry[];
  /** A file tab's "Open with…" row and its page. */
  openWith?: FilePanelOpenWithMenu;
  /** A file tab's reveal, open, download and copy rows. */
  fileMenu?: ReactElement | null;
}): ReactElement {
  const { t } = useTranslation();
  const closeTab = useCallback(() => void onCloseTab(tabId), [onCloseTab, tabId]);
  const hasMenu = menuEntries.some((entry) => {
    if (entry.kind === "file-actions") return Boolean(fileMenu);
    if (entry.kind === "file-panel-open-with") return Boolean(openWith?.trigger);
    return true;
  });
  return (
    <View style={styles.actions}>
      {hasMenu ? (
        <DropdownMenu compactMode="sheet">
          <DropdownMenuTrigger
            testID={`${menuTestIDBase}-trigger`}
            accessibilityRole="button"
            accessibilityLabel={t("workspace.tabs.menu.openFor", { label: presentationLabel })}
            style={mobileTabMenuTriggerStyle}
          >
            <ThemedEllipsis size={14} uniProps={mutedColorMapping} />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            side="bottom"
            align="end"
            width={220}
            sheetTitle={presentationLabel}
            pages={openWith?.pages}
            testID={menuTestIDBase}
          >
            {menuEntries.map((entry) => {
              if (entry.kind === "file-actions") {
                return <Fragment key={entry.key}>{fileMenu}</Fragment>;
              }
              if (entry.kind === "file-panel-open-with") {
                return <Fragment key={entry.key}>{openWith?.trigger}</Fragment>;
              }
              return <MobileTabDropdownMenuItem key={entry.key} entry={entry} />;
            })}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
      <PressHighlight
        testID={`workspace-mobile-tab-close-${tabId}`}
        accessibilityRole="button"
        accessibilityLabel={t("workspace.tabs.menu.close")}
        accessibilityHint={presentationLabel}
        style={mobileTabMenuTriggerStyle}
        onPress={closeTab}
      >
        <ThemedX size={16} uniProps={mutedColorMapping} />
      </PressHighlight>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  actions: { flexDirection: "row", alignItems: "center", gap: 4 },
  mobileTabMenuTrigger: {
    width: 40,
    height: 40,
    borderRadius: theme.borderRadius.md,
    alignItems: "center",
    justifyContent: "center",
  },
  mobileTabMenuTriggerActive: {
    backgroundColor: theme.colors.surface2,
  },
  menuItemHint: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
}));
