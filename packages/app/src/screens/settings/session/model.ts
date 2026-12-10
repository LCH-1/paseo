import {
  DaemonConnectionError,
  type DaemonClient,
  type FetchAgentsEntry,
} from "@getpaseo/client/internal/daemon-client";
import type {
  AgentFeature,
  AgentProvider,
  AgentSessionConfig,
} from "@getpaseo/protocol/agent-types";
import { FAST_MODE_FEATURE_ID, SPEED_FEATURE_ID } from "@/agent-controls/policy";
import {
  mergeProviderPreferences,
  type FormPreferences,
} from "@/create-agent-preferences/preferences";

export interface SessionSettingsSelection {
  model: string;
  mode: string;
  thinking: string;
  speed: string;
}

export const EMPTY_SESSION_SETTINGS: SessionSettingsSelection = {
  model: "",
  mode: "",
  thinking: "",
  speed: "",
};

export function openSessionSettings() {
  let state = { hostId: "", provider: "", target: "all", selection: EMPTY_SESSION_SETTINGS };
  const listeners = new Set<() => void>();
  function publish(next: typeof state) {
    state = next;
    for (const listener of listeners) listener();
  }
  return {
    getState: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setHost(hostId: string) {
      publish({ ...state, hostId, provider: "", selection: EMPTY_SESSION_SETTINGS });
    },
    setProvider(provider: string) {
      publish({ ...state, provider, selection: EMPTY_SESSION_SETTINGS });
    },
    setModel(model: string) {
      publish({ ...state, selection: { ...state.selection, model, thinking: "", speed: "" } });
    },
    setTarget(target: string) {
      publish({ ...state, target, provider: "", selection: EMPTY_SESSION_SETTINGS });
    },
    select(selection: Partial<SessionSettingsSelection>) {
      publish({ ...state, selection: { ...state.selection, ...selection } });
    },
  };
}

interface TargetHost {
  serverId: string;
}

export function resolveSessionSettingsHostId(input: {
  target: string;
  hostId: string;
  hosts: readonly TargetHost[];
}) {
  if (input.target !== "all") return input.target;
  return input.hostId || input.hosts[0]?.serverId || "";
}

export function selectSessionSettingsHosts<Host extends TargetHost>(input: {
  target: string;
  hosts: Host[];
}) {
  return input.target === "all"
    ? input.hosts
    : input.hosts.filter((host) => host.serverId === input.target);
}

export function hasSessionSettings(selection: SessionSettingsSelection) {
  return Boolean(selection.model || selection.mode || selection.thinking || selection.speed);
}

export function resolveSpeedFeature(features: readonly AgentFeature[]) {
  return (
    features.find((feature) => feature.id === SPEED_FEATURE_ID && feature.type === "select") ??
    features.find((feature) => feature.id === FAST_MODE_FEATURE_ID && feature.type === "toggle")
  );
}

export function resolveSpeedSetting(features: readonly AgentFeature[], value: string) {
  const feature = resolveSpeedFeature(features);
  if (!feature) return null;
  if (feature.type === "select") {
    return feature.options.some((option) => option.id === value) ? { id: feature.id, value } : null;
  }
  if (feature.type === "toggle" && (value === "on" || value === "off")) {
    return { id: feature.id, value: value === "on" };
  }
  return null;
}

export function saveSessionDefaults(input: {
  preferences: FormPreferences;
  provider: AgentProvider;
  selection: SessionSettingsSelection;
  features: readonly AgentFeature[];
  modelId?: string;
}) {
  const { selection } = input;
  const thinkingModelId =
    input.modelId ||
    selection.model ||
    input.preferences.providerPreferences?.[input.provider]?.model;
  if (selection.thinking && !thinkingModelId)
    throw new Error("Select a model before saving thinking preferences");
  const speed = resolveSpeedSetting(input.features, selection.speed);
  if (selection.speed && !speed)
    throw new Error(`Speed '${selection.speed}' is unavailable for this account or model`);
  return mergeProviderPreferences({
    preferences: input.preferences,
    provider: input.provider,
    updates: {
      model: selection.model || undefined,
      ...(selection.mode ? { mode: selection.mode, modeIsDefault: true } : {}),
      ...(selection.thinking && thinkingModelId
        ? { thinkingByModel: { [thinkingModelId]: selection.thinking } }
        : {}),
      ...(selection.speed && speed ? { featureValues: { [speed.id]: speed.value } } : {}),
    },
  });
}

export interface SessionSettingsHost {
  label: string;
  getClient: () => Promise<DaemonClient | null>;
}

interface SessionSettingsRuntime {
  acquireConnectionDemand(serverId: string): () => void;
  getSnapshot(serverId: string): { connectionStatus: string } | null;
  getClient(serverId: string): DaemonClient | null;
  subscribe(serverId: string, listener: () => void): () => void;
}

export async function withSessionSettingsHosts<Result>(
  input: {
    hosts: readonly (TargetHost & { label: string })[];
    runtime: SessionSettingsRuntime;
    timeoutMs?: number;
  },
  apply: (hosts: SessionSettingsHost[]) => Promise<Result>,
): Promise<Result> {
  const releases: (() => void)[] = [];
  const stopWaiting = new Set<() => void>();
  const { runtime } = input;
  function connectedClient(serverId: string) {
    return runtime.getSnapshot(serverId)?.connectionStatus === "online"
      ? runtime.getClient(serverId)
      : null;
  }
  function waitForClient(serverId: string): Promise<DaemonClient | null> {
    const initialClient = connectedClient(serverId);
    if (initialClient) return Promise.resolve(initialClient);
    return new Promise((resolve, reject) => {
      let done = false;
      let unsubscribe = () => {};
      function finish(client: DaemonClient | null, error?: unknown) {
        if (done) return;
        done = true;
        stopWaiting.delete(cancel);
        clearTimeout(timer);
        unsubscribe();
        if (error) reject(error);
        else resolve(client);
      }
      const timer = setTimeout(() => finish(null), input.timeoutMs ?? 10_000);
      const cancel = () => finish(null);
      stopWaiting.add(cancel);
      function check() {
        try {
          const client = connectedClient(serverId);
          if (client) finish(client);
        } catch (error) {
          finish(null, error);
        }
      }
      try {
        unsubscribe = runtime.subscribe(serverId, check);
        // Subscription may synchronously publish the first ready snapshot.
        if (done) unsubscribe();
        else check();
      } catch (error) {
        finish(null, error);
      }
    });
  }
  try {
    for (const host of input.hosts) {
      releases.push(runtime.acquireConnectionDemand(host.serverId));
    }
    const hosts = input.hosts.map((host) => ({
      label: host.label,
      getClient: () => waitForClient(host.serverId),
    }));
    return await apply(hosts);
  } finally {
    for (const stop of stopWaiting) stop();
    for (const release of releases.toReversed()) release();
  }
}

export interface SessionSettingsFailure {
  host: string;
  session: string;
  message: string;
}

export interface SessionSettingsResult {
  applied: number;
  failed: number;
  failures: SessionSettingsFailure[];
  skippedHosts: string[];
  notices: string[];
}

async function applySession(input: {
  client: DaemonClient;
  agentId: string;
  selection: SessionSettingsSelection;
}) {
  const { client, agentId, selection } = input;
  const notices: string[] = [];
  // Feature availability can change with the model; read it after the model update.
  if (selection.model) await client.setAgentModel(agentId, selection.model);
  if (selection.mode) {
    const notice = await client.setAgentMode(agentId, selection.mode);
    if (notice) notices.push(notice.message);
  }
  if (selection.thinking) {
    const notice = await client.setAgentThinkingOption(agentId, selection.thinking);
    if (notice) notices.push(notice.message);
  }
  if (selection.speed) {
    const snapshot = await client.fetchAgent(agentId);
    if (!snapshot) throw new Error("Session no longer exists");
    const agent = snapshot.agent;
    const config: AgentSessionConfig = { provider: agent.provider, cwd: agent.cwd };
    if (agent.model) config.model = agent.model;
    if (agent.currentModeId) config.modeId = agent.currentModeId;
    if (agent.thinkingOptionId) config.thinkingOptionId = agent.thinkingOptionId;
    const payload = await client.listProviderFeatures(config);
    if (payload.error) throw new Error(payload.error);
    const speed = resolveSpeedSetting(payload.features ?? [], selection.speed);
    if (!speed)
      throw new Error(`Speed '${selection.speed}' is unavailable for this account or model`);
    await client.setAgentFeature(agentId, speed.id, speed.value);
  }
  return notices;
}

async function loadTargets(client: DaemonClient, provider: AgentProvider) {
  const targets = new Map<string, FetchAgentsEntry["agent"]>();
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await client.fetchAgents({
      filter: { includeArchived: false },
      sort: [{ key: "created_at", direction: "desc" }],
      page: { limit: 200, ...(cursor ? { cursor } : {}) },
    });
    for (const entry of page.entries) {
      const matches = entry.agent.provider === provider && !entry.agent.archivedAt;
      if (matches) targets.set(entry.agent.id, entry.agent);
    }
    if (!page.pageInfo.hasMore) break;
    const next = page.pageInfo.nextCursor;
    if (!next || seen.has(next)) throw new Error("Session list did not advance to the next page");
    seen.add(next);
    cursor = next;
  } while (cursor);
  return [...targets.values()];
}

async function applyHostSettings(input: {
  host: SessionSettingsHost;
  provider: AgentProvider;
  selection: SessionSettingsSelection;
}): Promise<SessionSettingsResult> {
  const result: SessionSettingsResult = {
    applied: 0,
    failed: 0,
    failures: [],
    skippedHosts: [],
    notices: [],
  };
  const { host, provider, selection } = input;
  function addFailure(session: string, error: unknown) {
    result.failures.push({
      host: host.label,
      session,
      message: error instanceof Error ? error.message : String(error),
    });
  }
  try {
    const client = await host.getClient();
    if (!client) {
      result.skippedHosts.push(host.label);
      return result;
    }
    let targets;
    try {
      targets = await loadTargets(client, provider);
    } catch (error) {
      if (!(error instanceof DaemonConnectionError) || error.code !== "DAEMON_CONNECTION_LOST")
        throw error;
      const recovered = await host.getClient();
      if (!recovered) throw error;
      targets = await loadTargets(recovered, provider);
    }
    // The registry may switch transports while a long batch is in progress.
    for (const [index, agent] of targets.entries()) {
      const current = await host.getClient();
      if (!current) {
        result.failed += targets.length - index;
        addFailure("", new DaemonConnectionError("Host disconnected while applying settings"));
        break;
      }
      try {
        const notices = await applySession({ client: current, agentId: agent.id, selection });
        result.applied += 1;
        result.notices.push(...notices);
      } catch (error) {
        // A lost response can follow a committed write. Continue without replaying it.
        result.failed += 1;
        addFailure(agent.title ?? agent.id, error);
      }
    }
  } catch (error) {
    addFailure("", error);
  }
  return result;
}

export async function applySessionSettings(input: {
  hosts: SessionSettingsHost[];
  provider: AgentProvider;
  selection: SessionSettingsSelection;
}): Promise<SessionSettingsResult> {
  const { hosts, provider, selection } = input;
  const results = await Promise.all(
    hosts.map((host) => applyHostSettings({ host, provider, selection })),
  );
  return {
    applied: results.reduce((count, result) => count + result.applied, 0),
    failed: results.reduce((count, result) => count + result.failed, 0),
    failures: results.flatMap((result) => result.failures),
    skippedHosts: results.flatMap((result) => result.skippedHosts),
    notices: results.flatMap((result) => result.notices),
  };
}
