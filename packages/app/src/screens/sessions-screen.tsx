import { useMemo, useState, useCallback, useEffect } from "react";
import { View, Text } from "react-native";
import { useIsFocused } from "expo-router/react-navigation";
import { router, useLocalSearchParams } from "expo-router";
import { StyleSheet, useUnistyles } from "react-native-unistyles";
import ChevronLeft from "lucide-react-native/icons/chevron-left";
import Import from "lucide-react-native/icons/import";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { MenuHeader } from "@/components/headers/menu-header";
import { Button } from "@/components/ui/button";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { SessionHistoryTable } from "@/screens/session-history/session-history-table";
import { SearchField } from "@/components/ui/search-field";
import { HostFilter } from "@/components/hosts/host-filter";
import { ALL_HOSTS_OPTION_ID } from "@/components/hosts/host-picker";
import { useAgentHistory, type AgentHistoryHostError } from "@/hooks/use-agent-history";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { useImportSession } from "@/hooks/use-import-session";
import { useHosts } from "@/runtime/host-runtime";
import { buildHostWorkspaceRoute, buildNewWorkspaceRoute } from "@/utils/host-routes";
import { NewWorkspaceTabsBar, useHistoryTabPresence } from "@/workspace-tabs/new-workspace-tabs";
import { DesktopTopTabsBar } from "@/workspace-tabs/desktop-top-tabs-bar";
import { useIsCompactFormFactor } from "@/constants/layout";
import { getDesktopHost } from "@/desktop/host";
import { getProjectWindowScope } from "@/project-window/state";

/** Long enough that a typed word is one request, short enough to feel live. */
const SEARCH_DEBOUNCE_MS = 200;

const sessionsHostOptionTestID = (serverId: string) => `sessions-host-filter-item-${serverId}`;

/** An empty list means something different once a query is narrowing it. */
function resolveEmptyText(input: {
  t: TFunction;
  isSearching: boolean;
  isAllHosts: boolean;
}): string {
  if (input.isSearching) return input.t("sessions.noMatches");
  if (input.isAllHosts) return input.t("sessions.empty");
  return "No sessions for this host";
}

export function SessionsScreen() {
  const isFocused = useIsFocused();
  const { historyServerId, historyWorkspaceId, historySearch } = useLocalSearchParams<{
    historyServerId?: string;
    historyWorkspaceId?: string;
    historySearch?: string;
  }>();

  if (!isFocused) {
    return <View style={styles.container} />;
  }

  return (
    <SessionsScreenContent
      key={JSON.stringify([historyServerId, historyWorkspaceId, historySearch])}
      initialServerId={historyServerId}
      workspaceId={historyWorkspaceId}
      initialSearch={historySearch}
    />
  );
}

function SessionsTopBar({ title }: { title: string }) {
  // Electron windows never take the compact header, matching the workspace screen.
  const isCompact = useIsCompactFormFactor() && getDesktopHost() === null;
  if (!isCompact) return <DesktopTopTabsBar />;
  return (
    <>
      <MenuHeader title={title} />
      <NewWorkspaceTabsBar />
    </>
  );
}

function useHistoryHostFilter({
  serverId,
  workspaceId,
}: {
  serverId?: string;
  workspaceId?: string;
}) {
  const allHosts = useHosts();
  const scope = getProjectWindowScope();
  const hosts = useMemo(
    () => (scope ? allHosts.filter((host) => host.serverId === scope.serverId) : allHosts),
    [allHosts, scope],
  );
  const [selectedHost, setSelectedHost] = useState(serverId ?? ALL_HOSTS_OPTION_ID);
  useEffect(() => {
    if (
      !workspaceId &&
      selectedHost !== ALL_HOSTS_OPTION_ID &&
      !hosts.some((host) => host.serverId === selectedHost)
    ) {
      setSelectedHost(ALL_HOSTS_OPTION_ID);
    }
  }, [hosts, selectedHost, workspaceId]);
  return { hosts, selectedHost, setSelectedHost, showHostFilter: !workspaceId && hosts.length > 1 };
}

function historyView(input: {
  count: number;
  isInitialLoad: boolean;
  isError: boolean;
  missingHosts: number;
}) {
  if (input.count > 0) return "table";
  if (input.isInitialLoad) return "loading";
  if (input.isError) return "failed";
  if (input.missingHosts > 0) return "unavailable";
  return "empty";
}

function HistoryHostNotice({ hosts }: { hosts: AgentHistoryHostError[] }) {
  const { t } = useTranslation();
  const pending = hosts.filter((host) => host.connecting).map((host) => host.serverName);
  const failed = hosts.filter((host) => !host.connecting).map((host) => host.serverName);
  return (
    <View style={styles.hostNoticeText}>
      {pending.length > 0 ? (
        <Text style={styles.hint} testID="sessions-connecting">
          {t("agentPanel.unavailable.connecting", { serverLabel: pending.join(", ") })}
        </Text>
      ) : null}
      {failed.length > 0 ? (
        <Text style={styles.hint}>{t("sessions.hostLoadFailed", { host: failed.join(", ") })}</Text>
      ) : null}
    </View>
  );
}

function SessionsScreenContent({
  initialServerId,
  workspaceId,
  initialSearch,
}: {
  initialServerId?: string;
  workspaceId?: string;
  initialSearch?: string;
}) {
  useHistoryTabPresence();
  const { theme } = useUnistyles();
  const { t } = useTranslation();
  const importSession = useImportSession();
  const { hosts, selectedHost, setSelectedHost, showHostFilter } = useHistoryHostFilter({
    serverId: initialServerId,
    workspaceId,
  });
  const [searchInput, setSearchInput] = useState(initialSearch ?? "");
  const search = useDebouncedValue(searchInput, SEARCH_DEBOUNCE_MS).trim();
  const historyServerId = selectedHost === ALL_HOSTS_OPTION_ID ? null : selectedHost;
  const {
    agents: historyAgents,
    hasMore,
    isInitialLoad,
    hostErrors,
    isLoadingMore,
    isError,
    isSearchSupported,
    isSearchTruncated,
    loadMore,
    refreshAll,
  } = useAgentHistory({
    serverId: historyServerId,
    search,
  });
  const agents = useMemo(
    () =>
      workspaceId
        ? historyAgents.filter(
            (agent) => agent.serverId === initialServerId && agent.workspaceId === workspaceId,
          )
        : historyAgents,
    [historyAgents, initialServerId, workspaceId],
  );
  const isSearching = isSearchSupported && search.length > 0;

  useEffect(() => {
    if (hasMore && !isLoadingMore && !isError) loadMore();
  }, [hasMore, isLoadingMore, isError, loadMore]);

  const [isManualRefresh, setIsManualRefresh] = useState(false);

  const handleRefresh = useCallback(() => {
    setIsManualRefresh(true);
    void refreshAll().finally(() => setIsManualRefresh(false));
  }, [refreshAll]);

  const emptyText = resolveEmptyText({
    t,
    isSearching,
    isAllHosts: selectedHost === ALL_HOSTS_OPTION_ID,
  });
  const showFilterRow = showHostFilter || isSearchSupported;
  const view = historyView({
    count: agents.length,
    isInitialLoad,
    isError,
    missingHosts: hostErrors.length,
  });

  const handleBack = useCallback(() => {
    router.navigate(
      initialServerId && workspaceId
        ? buildHostWorkspaceRoute(initialServerId, workspaceId)
        : buildNewWorkspaceRoute(),
    );
  }, [initialServerId, workspaceId]);

  const handleClearSearch = useCallback(() => setSearchInput(""), []);

  const listFooterComponent = useMemo(() => {
    // COMPAT(historyPagination): old daemons return a truncated relevance page.
    // Added in v0.8.0; remove after 2027-03-16 once the daemon floor supports search pagination.
    if (isSearchTruncated) {
      return (
        <View style={styles.footer}>
          <Text style={styles.footerHint}>{t("sessions.tooManyMatches")}</Text>
        </View>
      );
    }
    if (!hasMore) {
      return null;
    }
    return (
      <View style={styles.footer}>
        <Button variant="ghost" onPress={loadMore} disabled={isLoadingMore}>
          {isLoadingMore ? "Loading..." : t("sessions.actions.loadMore")}
        </Button>
      </View>
    );
  }, [hasMore, isLoadingMore, isSearchTruncated, loadMore, t]);

  return (
    <View style={styles.container}>
      <SessionsTopBar title={t("sessions.title")} />
      {showFilterRow ? (
        <View style={styles.filterContainer}>
          {isSearchSupported ? (
            <SearchField
              value={searchInput}
              onChangeText={setSearchInput}
              placeholder={t("sessions.searchPlaceholder")}
              clearAccessibilityLabel={t("sessions.actions.clearSearch")}
              testID="sessions-search-input"
              clearTestID="sessions-search-clear"
            />
          ) : null}
          {showHostFilter ? (
            <HostFilter
              hosts={hosts}
              selectedHost={selectedHost}
              onSelectHost={setSelectedHost}
              triggerTestID="sessions-host-filter-trigger"
              hostOptionTestID={sessionsHostOptionTestID}
            />
          ) : null}
        </View>
      ) : null}
      {hostErrors.length > 0 ? (
        <View testID="sessions-host-errors" style={styles.hostNotice}>
          <HistoryHostNotice hosts={hostErrors} />
          {view !== "failed" ? (
            <Button variant="ghost" disabled={isManualRefresh} onPress={handleRefresh}>
              {t("common.actions.retry")}
            </Button>
          ) : null}
        </View>
      ) : null}
      {view === "loading" ? (
        <View style={styles.loadingContainer}>
          <LoadingSpinner size="large" color={theme.colors.foregroundMuted} />
        </View>
      ) : null}
      {view === "failed" ? (
        <View style={styles.emptyContainer}>
          <Text style={styles.emptyText}>Unable to load sessions</Text>
          <Button variant="ghost" disabled={isManualRefresh} onPress={handleRefresh}>
            {t("common.actions.retry")}
          </Button>
        </View>
      ) : null}
      {view === "empty" ? (
        <View style={styles.emptyContainer} testID="sessions-empty">
          <Text style={styles.emptyText}>{emptyText}</Text>
          {isSearching ? (
            <Button variant="ghost" onPress={handleClearSearch}>
              {t("sessions.actions.clearSearch")}
            </Button>
          ) : (
            <Button variant="ghost" leftIcon={ChevronLeft} onPress={handleBack}>
              Back
            </Button>
          )}
          <Button variant="ghost" leftIcon={Import} onPress={importSession.open}>
            {t("importSession.title")}
          </Button>
        </View>
      ) : null}
      {view === "table" ? (
        <SessionHistoryTable
          agents={agents}
          isRefreshing={isManualRefresh}
          onRefresh={handleRefresh}
          footer={listFooterComponent}
          isLoadingPages={hasMore || isLoadingMore}
        />
      ) : null}
      {importSession.sheet}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: {
    flex: 1,
    backgroundColor: theme.colors.surface0,
  },
  hostNotice: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
  },
  hostNoticeText: { flex: 1 },
  hint: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  filterContainer: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: {
      xs: theme.spacing[3],
      md: theme.spacing[6],
    },
    paddingTop: theme.spacing[4],
  },
  emptyContainer: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    gap: theme.spacing[6],
    padding: theme.spacing[6],
  },
  emptyText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
  loadingContainer: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
  },
  footer: {
    alignItems: "center",
    paddingVertical: theme.spacing[4],
  },
  footerHint: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
}));
