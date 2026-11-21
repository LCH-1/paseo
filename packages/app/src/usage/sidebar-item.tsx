import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  Pressable,
  View,
  type LayoutChangeEvent,
  type PressableStateCallbackType,
} from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { Tooltip, TooltipTrigger, TooltipContent } from "@/components/ui/tooltip";
import { builtinSidebarNavLabelKey } from "@/sidebar-nav/model";
import { useUsagePreferences } from "./display";
import { useUsageHostId } from "./hosts";
import { useUsageHostReports } from "./queries";
import { UsageSourceIcon } from "./source-icon";
import { UsageMeter } from "./meter";
import { resolveProviderPinnedUsage, type PinnedUsageSource } from "./pinned";
import { PINNED_USAGE_DETAILS_MAX_WIDTH, PinnedUsageDetails } from "./pinned-details";
import type { UsagePreferences } from "./preferences";
import type { UsageReportEntry } from "./types";
import { UsageModal } from "./usage-modal";

interface UsageSummary {
  reports: readonly UsageReportEntry[];
  preferences: UsagePreferences;
  /** Each summary window with data on the usage host, under its provider; empty while none has. */
  sources: readonly PinnedUsageSource[];
}

function sourceOrder(key: string): number {
  if (key === "codex") return 0;
  if (key === "claude") return 1;
  return 2;
}

/** The usage host's reports, the usage preferences, and the summary they make. */
function useUsageSummary(): UsageSummary {
  const { preferences } = useUsagePreferences();
  const reports = useUsageHostReports(useUsageHostId());
  const sources = useMemo(
    () =>
      resolveProviderPinnedUsage(reports, { ...preferences, displayAs: "used" }).sort(
        (left, right) => sourceOrder(left.key) - sourceOrder(right.key),
      ),
    [preferences, reports],
  );
  return { reports, preferences, sources };
}

/** Whether the sidebar Usage item has anything to show. */
export function useHasUsageSummary(): boolean {
  return useUsageSummary().sources.length > 0;
}

/**
 * The sidebar footer's usage entry: each summary window's source icon and percent, and nothing
 * while no summary window has data, since the footer's Usage icon already opens Usage.
 * Pressing it opens the Usage modal.
 */
export function UsageSidebarItem() {
  const { t } = useTranslation();
  const label = t(builtinSidebarNavLabelKey("usage"));
  const openUsage = useOpenSidebarUsage();
  const summary = useUsageSummary();
  if (summary.sources.length === 0) return null;
  return <PinnedUsageTrigger label={label} summary={summary} onPress={openUsage} />;
}

const OpenSidebarUsageContext = createContext<(() => void) | null>(null);
const SidebarUsageWidthContext = createContext(320);

/**
 * One owner for the footer icon and summary: both open the Usage modal over the current screen.
 * The modal mounts on first open and unmounts once it has finished closing, so its host's reports
 * load only while it is shown.
 */
export function UsageSidebarRoot({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const [detailsWidth, setDetailsWidth] = useState(320);
  const measureWidth = useCallback((event: LayoutChangeEvent) => {
    const width = event.nativeEvent.layout.width;
    // Match the footer's outer inset, including the space above its Add project button.
    if (width > 16) setDetailsWidth(Math.min(PINNED_USAGE_DETAILS_MAX_WIDTH, width - 16));
  }, []);
  const openUsage = useCallback(() => {
    setMounted(true);
    setOpen(true);
  }, []);
  const closeUsage = useCallback(() => setOpen(false), []);
  const unmountUsage = useCallback(() => setMounted(false), []);

  return (
    <OpenSidebarUsageContext.Provider value={openUsage}>
      <SidebarUsageWidthContext.Provider value={detailsWidth}>
        <View style={styles.footerWidth} onLayout={measureWidth}>
          {children}
        </View>
      </SidebarUsageWidthContext.Provider>
      {mounted ? <UsageModal visible={open} onClose={closeUsage} onDismiss={unmountUsage} /> : null}
    </OpenSidebarUsageContext.Provider>
  );
}

/** Both sidebar entry points send the same open command. */
export function useOpenSidebarUsage(): () => void {
  const openUsage = useContext(OpenSidebarUsageContext);
  if (!openUsage) throw new Error("Sidebar Usage must be inside UsageSidebarRoot.");
  return openUsage;
}

function pinnedUsageLabel(label: string, sources: readonly PinnedUsageSource[]): string {
  const windows = sources.flatMap((source) => source.windows);
  return `${label}: ${windows.map((window) => window.label).join(", ")}`;
}

function triggerStyle({ hovered }: PressableStateCallbackType & { hovered?: boolean }) {
  return hovered ? [styles.trigger, styles.triggerHovered] : styles.trigger;
}

/** Provider icons and separate account meters only; details live in the hover card. */
function PinnedUsageTrigger({
  label,
  summary,
  onPress,
}: {
  label: string;
  summary: UsageSummary;
  onPress: () => void;
}) {
  const { sources, preferences } = summary;
  const detailsWidth = useContext(SidebarUsageWidthContext);
  return (
    <Tooltip delayDuration={250}>
      <TooltipTrigger asChild>
        <Pressable
          onPress={onPress}
          accessibilityRole="button"
          accessibilityLabel={pinnedUsageLabel(label, sources)}
          style={triggerStyle}
          testID="sidebar-usage"
        >
          <View style={styles.line}>
            {sources.map((source) => (
              <View key={source.key} style={styles.source}>
                <View testID="sidebar-usage-source" accessibilityLabel={source.key}>
                  <UsageSourceIcon svg={source.icon} size={14} />
                </View>
                {source.windows.map((window) => (
                  <View
                    key={window.key}
                    style={styles.meterSlot}
                    testID="sidebar-usage-meter"
                    accessibilityLabel={window.label}
                  >
                    <UsageMeter
                      percent={window.percent}
                      tone={window.tone}
                      displayAs="used"
                      style={styles.meter}
                    />
                  </View>
                ))}
              </View>
            ))}
          </View>
        </Pressable>
      </TooltipTrigger>
      <TooltipContent
        side="top"
        align="end"
        offset={8}
        maxWidth={PINNED_USAGE_DETAILS_MAX_WIDTH}
        style={[styles.detailsCard, { width: detailsWidth }]}
        testID="sidebar-usage-details"
      >
        <PinnedUsageHoverCard reports={summary.reports} preferences={preferences} />
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * The hover card, mounted each time it opens, so the time left to each reset counts from then.
 * It reads the reports the item already holds: a reports query of its own would refetch them on
 * every hover.
 */
function PinnedUsageHoverCard({
  reports,
  preferences,
}: {
  reports: readonly UsageReportEntry[];
  preferences: UsagePreferences;
}) {
  const [openedAt] = useState(Date.now);
  const providers = useMemo(
    () => resolveProviderPinnedUsage(reports, { ...preferences, displayAs: "used" }, openedAt),
    [openedAt, preferences, reports],
  );
  return <PinnedUsageDetails providers={providers} displayAs="used" />;
}

const styles = StyleSheet.create((theme) => ({
  footerWidth: {
    width: "100%",
  },
  trigger: {
    width: "100%",
    flexDirection: "row",
    alignItems: "center",
    overflow: "hidden",
    // Same row geometry and leading rail as Add project and the footer icons.
    minHeight: 28,
    paddingVertical: theme.spacing[1],
    paddingHorizontal: theme.spacing[2],
    borderRadius: theme.borderRadius.lg,
  },
  triggerHovered: {
    backgroundColor: theme.colors.surfaceSidebarHover,
  },
  line: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    overflow: "hidden",
    gap: theme.spacing[3],
  },
  source: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
  },
  meterSlot: {
    flex: 1,
    minWidth: 4,
  },
  meter: {
    height: 6,
    borderRadius: 3,
  },
  detailsCard: {
    paddingVertical: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
  },
}));
