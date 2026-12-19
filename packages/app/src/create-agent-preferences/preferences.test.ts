import { describe, expect, it, vi } from "vitest";
import { DaemonClient, DaemonConnectionError } from "@getpaseo/client/internal/daemon-client";
import type { AgentFeature } from "@getpaseo/protocol/agent-types";
import {
  AgentSnapshotPayloadSchema,
  FetchAgentsResponseMessageSchema,
} from "@getpaseo/protocol/messages";
import {
  applySessionSettings,
  EMPTY_SESSION_SETTINGS,
  openSessionSettings,
  resolveSpeedFeature,
  resolveSpeedSetting,
  resolveSessionSettingsHostId,
  selectSessionSettingsHosts,
  saveSessionDefaults,
  withSessionSettingsHosts,
} from "@/screens/settings/session/model";
import { CreateAgentPreferencesService } from "./service";
import AsyncStorage from "@react-native-async-storage/async-storage";
import {
  AsyncStorageCreateAgentPreferenceStorage,
  CREATE_AGENT_PREFERENCES_STORAGE_KEY,
  DEFAULT_MODE_STORAGE_KEY,
} from "./storage";
import {
  applyAgentProfilePreferences,
  mergeCreateAgentSelectionPreferences,
  mergeProviderPreferences,
  parseFormPreferences,
} from "./preferences";
import { FakeCreateAgentPreferenceStorage } from "./test-utils/fake-preference-storage";

describe("create agent preferences", () => {
  it("keeps a saved Codex default when another session uses a different mode", () => {
    const preferences = mergeProviderPreferences({
      preferences: {},
      provider: "codex",
      updates: { mode: "full-access", modeIsDefault: true },
    });
    const next = mergeCreateAgentSelectionPreferences({
      preferences: parseFormPreferences(preferences),
      provider: "codex",
      modelId: "gpt-5.5",
      modeId: "auto",
    });
    expect(next.providerPreferences?.codex).toEqual({
      model: "gpt-5.5",
      mode: "full-access",
      modeIsDefault: true,
    });
  });

  it("forgets a cleared Codex option without losing other preferences", () => {
    const next = mergeProviderPreferences({
      preferences: {
        providerPreferences: {
          codex: { options: { sandbox_mode: "read-only", plan_mode: false } },
          claude: { options: { fast_mode: true } },
        },
      },
      provider: "codex",
      updates: { options: { sandbox_mode: null } },
    });

    expect(next.providerPreferences).toEqual({
      codex: { options: { plan_mode: false } },
      claude: { options: { fast_mode: true } },
    });
  });

  it("connects scoped-out bulk targets before applying and releases every temporary connection", async () => {
    const client = new DaemonClient({
      url: "ws://unused",
      clientId: "bulk-connection-test",
      reconnect: { enabled: false },
    });
    let connected = false;
    const listeners = new Set<() => void>();
    const release = vi.fn();
    const runtime = {
      acquireConnectionDemand: vi.fn(() => release),
      getSnapshot: () => ({ connectionStatus: connected ? "online" : "connecting" }),
      getClient: () => (connected ? client : null),
      subscribe: (_id: string, listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    const apply = vi.fn<Parameters<typeof withSessionSettingsHosts>[1]>(async (hosts) => {
      expect(release).not.toHaveBeenCalled();
      const { label, getClient } = hosts[0]!;
      return { label, client: await getClient() };
    });
    const result = withSessionSettingsHosts(
      { hosts: [{ serverId: "remote", label: "Remote" }], runtime },
      apply,
    );
    expect(listeners.size).toBe(1);
    expect(runtime.acquireConnectionDemand).toHaveBeenCalledWith("remote");
    connected = true;
    for (const listener of listeners) listener();
    expect(await result).toEqual({ label: "Remote", client });
    expect(listeners.size).toBe(0);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("uses explicit target host IDs independently of the model catalog host", () => {
    const hosts = [
      { serverId: "work", label: "Work" },
      { serverId: "home", label: "Home" },
    ];
    expect(resolveSessionSettingsHostId({ hosts, target: "all", hostId: "home" })).toBe("home");
    expect(resolveSessionSettingsHostId({ hosts, target: "work", hostId: "home" })).toBe("work");
    expect(selectSessionSettingsHosts({ hosts, target: "work" })).toEqual([hosts[0]]);
    expect(selectSessionSettingsHosts({ hosts, target: "all" })).toEqual(hosts);
    const form = openSessionSettings();
    form.select({ model: "work-model", mode: "full-access", speed: "priority" });
    form.setTarget("home");
    expect(form.getState()).toMatchObject({
      target: "home",
      provider: "",
      selection: EMPTY_SESSION_SETTINGS,
    });
  });

  it("skips only hosts still unavailable after the connection deadline", async () => {
    vi.useFakeTimers();
    try {
      const client = new DaemonClient({
        url: "ws://unused",
        clientId: "bulk-deadline-test",
        reconnect: { enabled: false },
      });
      vi.spyOn(client, "fetchAgents").mockResolvedValue({
        requestId: "empty",
        entries: [],
        pageInfo: { nextCursor: null, prevCursor: null, hasMore: false },
      });
      const listeners = new Set<() => void>();
      const release = vi.fn();
      const apply = vi.fn((hosts) =>
        applySessionSettings({ hosts, provider: "codex", selection: EMPTY_SESSION_SETTINGS }),
      );
      const result = withSessionSettingsHosts(
        {
          hosts: [
            { serverId: "online", label: "Online" },
            { serverId: "offline", label: "Offline" },
          ],
          runtime: {
            acquireConnectionDemand: () => release,
            getSnapshot: (id) => ({ connectionStatus: id === "online" ? "online" : "offline" }),
            getClient: (id) => (id === "online" ? client : null),
            subscribe: (_id, listener) => {
              listeners.add(listener);
              return () => listeners.delete(listener);
            },
          },
        },
        apply,
      );
      await vi.advanceTimersByTimeAsync(9999);
      expect(client.fetchAgents).toHaveBeenCalledTimes(1);
      expect(release).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(await result).toMatchObject({ applied: 0, failed: 0, skippedHosts: ["Offline"] });
      expect(client.fetchAgents).toHaveBeenCalledTimes(1);
      expect(release).toHaveBeenCalledTimes(2);
      expect(listeners.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("releases temporary connections when applying settings fails", async () => {
    const client = new DaemonClient({
      url: "ws://unused",
      clientId: "bulk-failed-apply-test",
      reconnect: { enabled: false },
    });
    const release = vi.fn();
    await expect(
      withSessionSettingsHosts(
        {
          hosts: [{ serverId: "remote", label: "Remote" }],
          runtime: {
            acquireConnectionDemand: () => release,
            getSnapshot: () => ({ connectionStatus: "online" }),
            getClient: () => client,
            subscribe: vi.fn(),
          },
        },
        async () => {
          throw new Error("apply failed");
        },
      ),
    ).rejects.toThrow("apply failed");
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("reads targets again through the new connection when the first host transport drops", async () => {
    const first = new DaemonClient({ url: "ws://unused", clientId: "bulk-first-transport" });
    const second = new DaemonClient({ url: "ws://unused", clientId: "bulk-second-transport" });
    let current = first;
    const oldFetch = vi.spyOn(first, "fetchAgents").mockImplementation(async () => {
      current = second;
      throw new DaemonConnectionError("Connection lost");
    });
    const newFetch = vi.spyOn(second, "fetchAgents").mockResolvedValue({
      requestId: "replacement",
      entries: [],
      pageInfo: { nextCursor: null, prevCursor: null, hasMore: false },
    });
    const result = await applySessionSettings({
      hosts: [{ label: "Remote", getClient: async () => current }],
      provider: "codex",
      selection: { ...EMPTY_SESSION_SETTINGS, thinking: "high" },
    });
    expect(result).toMatchObject({ applied: 0, failed: 0, failures: [], skippedHosts: [] });
    expect(oldFetch).toHaveBeenCalledTimes(1);
    expect(newFetch).toHaveBeenCalledTimes(1);
  });

  it("releases earlier connections when acquiring another target fails", async () => {
    const release = vi.fn();
    const apply = vi.fn();
    await expect(
      withSessionSettingsHosts(
        {
          hosts: [
            { serverId: "first", label: "First" },
            { serverId: "second", label: "Second" },
          ],
          runtime: {
            acquireConnectionDemand: (id) => {
              if (id === "second") throw new Error("connect failed");
              return release;
            },
            getSnapshot: () => null,
            getClient: () => null,
            subscribe: vi.fn(),
          },
        },
        apply,
      ),
    ).rejects.toThrow("connect failed");
    expect(apply).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["claude", "bypassPermissions", "plan"],
    ["codex", "full-access", "auto"],
  ] as const)(
    "keeps the explicit %s default across individual sessions and profiles",
    (provider, globalMode, sessionMode) => {
      const remember = (modeId: string) =>
        mergeCreateAgentSelectionPreferences({
          preferences: { providerPreferences: { [provider]: { mode: globalMode } } },
          provider,
          modeId,
        });
      const lastUsed = remember(sessionMode);
      expect(lastUsed.providerPreferences?.[provider]?.mode).toBe(sessionMode);

      const saveDefault = (preferences: typeof lastUsed, mode: string) =>
        saveSessionDefaults({
          preferences,
          provider,
          selection: { ...EMPTY_SESSION_SETTINGS, mode },
          features: [],
        });
      const saved = parseFormPreferences(
        JSON.parse(JSON.stringify(saveDefault(lastUsed, globalMode))),
      );
      const selected = mergeCreateAgentSelectionPreferences({
        preferences: saved,
        provider,
        modeId: sessionMode,
      });
      const profiled = applyAgentProfilePreferences({
        preferences: selected,
        previousProvider: provider,
        previousProviderModeIds: [],
        provider,
        modelId: "session-model",
        modeId: sessionMode,
        thinkingOptionId: "",
        options: {},
      });
      expect(profiled.providerPreferences?.[provider]).toMatchObject({
        model: "session-model",
        mode: globalMode,
      });
      expect(saveDefault(profiled, sessionMode).providerPreferences?.[provider]?.mode).toBe(
        sessionMode,
      );
    },
  );

  it("saves bulk defaults without erasing thinking, features, or other providers", () => {
    const next = saveSessionDefaults({
      preferences: {
        isolation: "worktree",
        providerPreferences: {
          claude: { model: "opus" },
          codex: {
            model: "old",
            thinkingByModel: { old: "high" },
            options: { plan_mode: true },
          },
        },
      },
      provider: "codex",
      selection: { model: "new", mode: "full-access", thinking: "xhigh", speed: "default" },
      features: [
        {
          type: "select",
          id: "service_tier",
          label: "Speed",
          value: "priority",
          options: [
            { id: "default", label: "Normal" },
            { id: "priority", label: "Fast" },
          ],
        },
      ],
    });
    expect(parseFormPreferences(next)).toEqual({
      provider: "codex",
      isolation: "worktree",
      providerPreferences: {
        claude: { model: "opus" },
        codex: {
          model: "new",
          mode: "full-access",
          modeIsDefault: true,
          thinkingByModel: { old: "high", new: "xhigh" },
          options: { plan_mode: true, service_tier: "default" },
        },
      },
    });
  });

  it("keeps unchanged defaults and supports both Fast representations", () => {
    expect(
      saveSessionDefaults({
        preferences: {
          providerPreferences: {
            claude: { model: "opus", mode: "default", options: { fast_mode: true } },
          },
        },
        provider: "claude",
        selection: EMPTY_SESSION_SETTINGS,
        features: [],
      }).providerPreferences?.claude,
    ).toEqual({ model: "opus", mode: "default", options: { fast_mode: true } });
    expect(
      resolveSpeedSetting([{ type: "toggle", id: "fast_mode", label: "Fast", value: true }], "off"),
    ).toEqual({ id: "fast_mode", value: false });
    expect(resolveSpeedSetting([], "ultrafast")).toBeNull();
    expect(() =>
      saveSessionDefaults({
        preferences: {},
        provider: "claude",
        selection: { model: "", mode: "", thinking: "", speed: "on" },
        features: [],
      }),
    ).toThrow("Speed 'on' is unavailable");
  });

  it("resets selections when changing catalog host or provider", () => {
    const form = openSessionSettings();
    const changed = vi.fn();
    const unsubscribe = form.subscribe(changed);
    form.select({ model: "opus", speed: "on" });
    form.setProvider("codex");
    expect(form.getState().selection).toEqual(EMPTY_SESSION_SETTINGS);
    form.select({ mode: "full-access" });
    form.setHost("other-host");
    expect(form.getState()).toMatchObject({
      hostId: "other-host",
      provider: "",
      selection: EMPTY_SESSION_SETTINGS,
    });
    expect(changed).toHaveBeenCalledTimes(4);
    unsubscribe();
  });

  it.each(["priority", "ultrafast", "future-tier"])(
    "uses advertised speed %s verbatim and rejects it when account or model eligibility changes",
    (tier) => {
      const baseOptions = [
        { id: "default", label: "Normal" },
        { id: "priority", label: "Fast" },
      ];
      const available: AgentFeature = {
        type: "select",
        id: "service_tier",
        label: "Speed",
        value: "default",
        options: [...baseOptions.filter((option) => option.id !== tier), { id: tier, label: tier }],
      };
      expect(resolveSpeedFeature([available])).toBe(available);
      expect(resolveSpeedSetting([available], tier)).toEqual({ id: "service_tier", value: tier });
      const selection = { ...EMPTY_SESSION_SETTINGS, speed: tier };
      const preferences = {
        providerPreferences: {
          codex: { options: { plan_mode: true, service_tier: "default" } },
          claude: { options: { fast_mode: true } },
        },
      };
      const next = saveSessionDefaults({
        preferences,
        provider: "codex",
        selection,
        features: [available],
      });
      expect(next.providerPreferences?.codex?.options).toEqual({
        plan_mode: true,
        service_tier: tier,
      });
      expect(next.providerPreferences?.claude).toEqual(preferences.providerPreferences.claude);
      const downgraded: AgentFeature = {
        ...available,
        options: available.options.filter((option) => option.id !== tier),
      };
      expect(resolveSpeedSetting([downgraded], tier)).toBeNull();
      expect(() =>
        saveSessionDefaults({ preferences, provider: "codex", selection, features: [downgraded] }),
      ).toThrow(`Speed '${tier}' is unavailable`);
      expect(preferences.providerPreferences.codex.options.service_tier).toBe("default");
      expect(
        resolveSpeedSetting(
          [{ type: "toggle", id: "fast_mode", label: "Fast", value: false }],
          tier,
        ),
      ).toBeNull();
    },
  );

  it("keeps an existing ultrafast preference when only unrelated defaults change", () => {
    const preferences = {
      providerPreferences: { codex: { options: { service_tier: "ultrafast" } } },
    };
    expect(
      saveSessionDefaults({
        preferences,
        provider: "codex",
        selection: { ...EMPTY_SESSION_SETTINGS, mode: "full-access" },
        features: [],
      }).providerPreferences?.codex,
    ).toEqual({ mode: "full-access", modeIsDefault: true, options: { service_tier: "ultrafast" } });
    expect(
      resolveSpeedSetting([{ type: "toggle", id: "fast_mode", label: "Fast", value: false }], "on"),
    ).toEqual({ id: "fast_mode", value: true });
  });

  it("stores thinking against the effective model and clears it when selecting another model", () => {
    const next = saveSessionDefaults({
      preferences: {},
      provider: "codex",
      selection: { ...EMPTY_SESSION_SETTINGS, thinking: "high" },
      features: [],
      modelId: "effective-model",
    });
    expect(next.providerPreferences?.codex).toEqual({
      thinkingByModel: { "effective-model": "high" },
    });
    const form = openSessionSettings();
    form.select({ thinking: "high", mode: "full-access", speed: "ultrafast" });
    form.setModel("different-model");
    expect(form.getState().selection).toEqual({
      model: "different-model",
      mode: "full-access",
      thinking: "",
      speed: "",
    });
  });

  it.each(["priority", "ultrafast"])(
    "paginates %s updates and isolates failures without changing another provider or archived sessions",
    async (speed) => {
      const client = new DaemonClient({
        url: "ws://unused",
        clientId: "bulk-settings-test",
        reconnect: { enabled: false },
      });
      const agent = AgentSnapshotPayloadSchema.parse({
        id: "first",
        provider: "codex",
        cwd: "/repo",
        model: "old",
        createdAt: "2026-10-26T00:00:00Z",
        updatedAt: "2026-10-26T00:00:00Z",
        lastUserMessageAt: null,
        status: "idle",
        capabilities: {
          supportsStreaming: true,
          supportsSessionPersistence: true,
          supportsDynamicModes: true,
          supportsMcpServers: true,
          supportsReasoningStream: true,
          supportsToolInvocations: true,
        },
        currentModeId: "default",
        availableModes: [],
        pendingPermissions: [],
        persistence: null,
        title: null,
      });
      function page(agents: (typeof agent)[], nextCursor: string | null) {
        return FetchAgentsResponseMessageSchema.parse({
          type: "fetch_agents_response",
          payload: {
            requestId: "test",
            entries: agents.map((snapshot) => ({
              agent: snapshot,
              project: {
                projectKey: "/repo",
                projectName: "repo",
                checkout: {
                  cwd: "/repo",
                  isGit: false,
                  currentBranch: null,
                  remoteUrl: null,
                  isPaseoOwnedWorktree: false,
                  mainRepoRoot: null,
                },
              },
            })),
            pageInfo: { nextCursor, prevCursor: null, hasMore: Boolean(nextCursor) },
          },
        }).payload;
      }
      const fetch = vi
        .spyOn(client, "fetchAgents")
        .mockResolvedValueOnce(
          page(
            [
              agent,
              { ...agent, id: "other-provider", provider: "claude" },
              { ...agent, id: "archived", archivedAt: "2026-10-25T00:00:00Z" },
            ],
            "next",
          ),
        )
        .mockResolvedValueOnce(
          page(
            [
              { ...agent, id: "broken" },
              { ...agent, id: "missing-directory" },
              { ...agent, id: "last" },
            ],
            null,
          ),
        );
      const calls: string[] = [];
      vi.spyOn(client, "setAgentModel").mockImplementation(async (id) => {
        calls.push(`${id}:model`);
        if (id === "broken") throw new Error("model rejected");
        if (id === "missing-directory")
          throw new Error("Working directory does not exist: /missing-project");
      });
      vi.spyOn(client, "setAgentMode").mockImplementation(async (id) => {
        calls.push(`${id}:mode`);
        return null;
      });
      vi.spyOn(client, "setAgentThinkingOption").mockImplementation(async (id, option) => {
        calls.push(`${id}:thinking:${option}`);
        return null;
      });
      vi.spyOn(client, "fetchAgent").mockImplementation(async () => ({
        agent: { ...agent, model: "new" },
        project: null,
      }));
      vi.spyOn(client, "listProviderFeatures").mockResolvedValue({
        requestId: "features-test",
        fetchedAt: "2026-10-26T00:00:00Z",
        provider: "codex",
        features: [
          {
            type: "select",
            id: "service_tier",
            label: "Speed",
            value: "default",
            options: [
              { id: "default", label: "Normal" },
              { id: "priority", label: "Fast" },
              { id: "ultrafast", label: "Ultrafast" },
            ],
          },
        ],
      });
      const feature = vi.spyOn(client, "setAgentFeature").mockImplementation(async (id) => {
        calls.push(`${id}:fast`);
      });
      const result = await applySessionSettings({
        hosts: [
          { label: "online", getClient: async () => client },
          { label: "offline", getClient: async () => null },
        ],
        provider: "codex",
        selection: { model: "new", mode: "full-access", thinking: "high", speed },
      });
      expect(result).toMatchObject({
        applied: 2,
        failed: 2,
        skippedHosts: ["offline"],
        failures: [
          { host: "online", session: "broken", message: "model rejected" },
          {
            host: "online",
            session: "missing-directory",
            message: "Working directory does not exist: /missing-project",
          },
        ],
      });
      expect(fetch).toHaveBeenLastCalledWith({
        filter: { includeArchived: false },
        sort: [{ key: "created_at", direction: "desc" }],
        page: { limit: 200, cursor: "next" },
      });
      expect(calls).toEqual([
        "first:model",
        "first:mode",
        "first:thinking:high",
        "first:fast",
        "broken:model",
        "missing-directory:model",
        "last:model",
        "last:mode",
        "last:thinking:high",
        "last:fast",
      ]);
      expect(feature).toHaveBeenCalledWith("last", "service_tier", speed);

      // A different host/account/model may advertise fewer tiers than the catalog host.
      fetch.mockReset().mockResolvedValue(page([agent, { ...agent, id: "last" }], null));
      vi.mocked(client.fetchAgent).mockImplementation(async (id) => ({
        agent: { ...agent, id, cwd: id === "first" ? "/eligible" : "/restricted" },
        project: null,
      }));
      vi.mocked(client.listProviderFeatures).mockImplementation(async (config) => ({
        requestId: "eligibility-test",
        fetchedAt: "2026-10-26T00:00:00Z",
        provider: "codex",
        features: [
          {
            type: "select",
            id: "service_tier",
            label: "Speed",
            value: "default",
            options: [
              { id: "default", label: "Normal" },
              ...(config.cwd === "/eligible" ? [{ id: speed, label: speed }] : []),
            ],
          },
        ],
      }));
      feature.mockClear();
      const restricted = await applySessionSettings({
        hosts: [{ label: "mixed account", getClient: async () => client }],
        provider: "codex",
        selection: { ...EMPTY_SESSION_SETTINGS, speed },
      });
      expect(restricted).toMatchObject({
        applied: 1,
        failed: 1,
        failures: [
          {
            host: "mixed account",
            session: "last",
            message: `Speed '${speed}' is unavailable for this account or model`,
          },
        ],
      });
      expect(feature).toHaveBeenCalledExactlyOnceWith("first", "service_tier", speed);
    },
  );

  it("keeps the selected mode after saving model and thinking", async () => {
    const storage = new FakeCreateAgentPreferenceStorage();
    const preferences = new CreateAgentPreferencesService(storage);

    const modelWrite = preferences.update((current) =>
      mergeProviderPreferences({
        preferences: current,
        provider: "codex",
        updates: { model: "gpt-5.5", thinkingByModel: { "gpt-5.5": "high" } },
      }),
    );
    await storage.nextWrite();

    const modeWrite = preferences.update((current) =>
      mergeProviderPreferences({
        preferences: current,
        provider: "codex",
        updates: { mode: "full-access" },
      }),
    );

    expect(storage.pendingWriteCount()).toBe(1);
    storage.finishOldestWrite();
    await modelWrite;

    await storage.nextWrite();
    storage.finishOldestWrite();
    await modeWrite;

    expect(storage.savedPreferences()).toEqual({
      provider: "codex",
      providerPreferences: {
        codex: {
          model: "gpt-5.5",
          thinkingByModel: { "gpt-5.5": "high" },
          mode: "full-access",
        },
      },
    });
  });

  it("rejects a non-JSON provider option without replacing the saved preferences with empty defaults", async () => {
    const initial = {
      provider: "codex",
      providerPreferences: { codex: { mode: "full-access", modeIsDefault: true as const } },
    };
    const write = vi.fn(async () => {});
    const preferences = new CreateAgentPreferencesService({ read: async () => initial, write });
    await expect(
      preferences.update((current) =>
        mergeProviderPreferences({
          preferences: current,
          provider: "claude",
          updates: { options: { max_tokens: Number.NaN } },
        }),
      ),
    ).rejects.toThrow();
    expect(write).not.toHaveBeenCalled();
    expect(await preferences.update({ isolation: "worktree" })).toEqual({
      ...initial,
      isolation: "worktree",
    });
  });

  it("keeps explicit defaults and the prior form when validation or the second storage write fails", async () => {
    const form = { provider: "claude", providerPreferences: { claude: { mode: "default" } } };
    const original = new Map([
      [CREATE_AGENT_PREFERENCES_STORAGE_KEY, JSON.stringify(form)],
      [DEFAULT_MODE_STORAGE_KEY, JSON.stringify({ claude: "default" })],
    ]);
    const data = new Map(original);
    const get = vi
      .spyOn(AsyncStorage, "getItem")
      .mockImplementation(async (key) => data.get(key) ?? null);
    const remove = vi.spyOn(AsyncStorage, "removeItem").mockImplementation(async (key) => {
      data.delete(key);
    });
    const set = vi.spyOn(AsyncStorage, "setItem").mockImplementation(async (key, value) => {
      if (key === CREATE_AGENT_PREFERENCES_STORAGE_KEY) throw new Error("disk full");
      data.set(key, value);
    });
    try {
      const storage = new AsyncStorageCreateAgentPreferenceStorage();
      await expect(
        storage.write({
          providerPreferences: { claude: { options: { invalid: undefined } } },
        }),
      ).rejects.toThrow();
      expect(data).toEqual(original);
      expect(set).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
      await expect(
        storage.write({
          providerPreferences: { codex: { mode: "full-access", modeIsDefault: true } },
        }),
      ).rejects.toThrow("disk full");
      expect(data).toEqual(original);
      expect(await storage.read()).toEqual({
        provider: "claude",
        providerPreferences: { claude: { mode: "default", modeIsDefault: true } },
      });
    } finally {
      get.mockRestore();
      set.mockRestore();
      remove.mockRestore();
    }
  });

  it("does not commit a failed write or leak it into the next update", async () => {
    const storage = new FakeCreateAgentPreferenceStorage();
    const preferences = new CreateAgentPreferencesService(storage);

    const failedWrite = preferences.update({ provider: "claude" });
    await storage.nextWrite();
    storage.failOldestWrite(new Error("disk full"));
    await expect(failedWrite).rejects.toThrow("disk full");

    expect(await preferences.load()).toEqual({});

    const successfulWrite = preferences.update({ isolation: "worktree" });
    await storage.nextWrite();
    storage.finishOldestWrite();
    await successfulWrite;

    expect(storage.savedPreferences()).toEqual({ isolation: "worktree" });
  });

  it("preserves the bulk thinking default when saving a session selection", async () => {
    const storage = new FakeCreateAgentPreferenceStorage({
      stored: {
        provider: "codex",
        providerPreferences: { codex: { thinkingByModel: { "gpt-5.5": "low" } } },
      },
    });
    const preferences = new CreateAgentPreferencesService(storage);

    const saveSelection = preferences.update((current) =>
      mergeCreateAgentSelectionPreferences({
        preferences: current,
        provider: "codex",
        modelId: "gpt-5.5",
        modeId: "full-access",
        thinkingOptionId: "high",
        options: { service_tier: "fast" },
      }),
    );

    await storage.nextWrite();
    storage.finishOldestWrite();
    await saveSelection;

    expect(storage.savedPreferences()).toEqual({
      provider: "codex",
      providerPreferences: {
        codex: {
          model: "gpt-5.5",
          mode: "full-access",
          thinkingByModel: { "gpt-5.5": "low" },
          options: { service_tier: "fast" },
        },
      },
    });
  });

  it("does not erase a saved mode when a later partial update has no mode", () => {
    expect(
      mergeProviderPreferences({
        preferences: {
          provider: "codex",
          providerPreferences: {
            codex: {
              model: "gpt-5.5",
              mode: "full-access",
              thinkingByModel: { "gpt-5.5": "high" },
            },
          },
        },
        provider: "codex",
        updates: {
          model: "gpt-5.6",
          mode: undefined,
          thinkingByModel: undefined,
          options: undefined,
        },
      }),
    ).toEqual({
      provider: "codex",
      providerPreferences: {
        codex: {
          model: "gpt-5.6",
          mode: "full-access",
          thinkingByModel: { "gpt-5.5": "high" },
        },
      },
    });
  });

  it("erases a saved mode when a complete selection explicitly has no mode", () => {
    expect(
      mergeCreateAgentSelectionPreferences({
        preferences: {
          provider: "pi",
          providerPreferences: { pi: { model: "anthropic/sonnet", mode: "full-access" } },
        },
        provider: "pi",
        modelId: "anthropic/sonnet",
        modeId: null,
      }),
    ).toEqual({
      provider: "pi",
      providerPreferences: { pi: { model: "anthropic/sonnet" } },
    });
  });

  it("repairs the previous provider while applying a profile", () => {
    expect(
      applyAgentProfilePreferences({
        preferences: {
          provider: "pi",
          providerPreferences: {
            pi: { model: "anthropic/sonnet", mode: "full-access" },
            mock: { model: "ten-second-stream", mode: "load-test" },
          },
        },
        previousProvider: "pi",
        previousProviderModeIds: [],
        provider: "mock",
        modelId: "one-minute-stream",
        modeId: "approval-test",
        thinkingOptionId: "",
        options: {},
      }),
    ).toEqual({
      provider: "mock",
      providerPreferences: {
        pi: { model: "anthropic/sonnet" },
        mock: { model: "one-minute-stream", mode: "approval-test", options: {} },
      },
    });
  });

  it("keeps an explicit bulk effort default when applying a different session profile", () => {
    const preferences = saveSessionDefaults({
      preferences: {},
      provider: "codex",
      selection: { ...EMPTY_SESSION_SETTINGS, model: "gpt-5.5", thinking: "low" },
      features: [],
    });
    const selected = applyAgentProfilePreferences({
      preferences,
      previousProvider: "codex",
      previousProviderModeIds: ["full-access"],
      provider: "codex",
      modelId: "gpt-5.5",
      modeId: "full-access",
      thinkingOptionId: "high",
      options: {},
    });
    expect(selected.providerPreferences?.codex?.thinkingByModel).toEqual({ "gpt-5.5": "low" });
    expect(
      saveSessionDefaults({
        preferences: selected,
        provider: "codex",
        selection: { ...EMPTY_SESSION_SETTINGS, thinking: "medium" },
        features: [],
      }).providerPreferences?.codex?.thinkingByModel,
    ).toEqual({ "gpt-5.5": "medium" });
  });

  it("loads invalid stored preferences as empty preferences", () => {
    expect(parseFormPreferences({ providerPreferences: { codex: { mode: 42 } } })).toEqual({});
  });

  it("strips the explicitly supported legacy location fields", () => {
    expect(
      parseFormPreferences({
        workingDir: "/old/workspace",
        provider: "codex",
        providerPreferences: {
          codex: {
            model: "gpt-5.4-mini",
            mode: "full-access",
            thinkingOptionId: "high",
          },
        },
        serverId: "old-host",
      }),
    ).toEqual({
      provider: "codex",
      providerPreferences: {
        codex: {
          model: "gpt-5.4-mini",
          mode: "full-access",
          thinkingByModel: { "gpt-5.4-mini": "high" },
        },
      },
    });
  });

  it("reads preferences saved as featureValues as options", () => {
    expect(
      parseFormPreferences({
        provider: "codex",
        providerPreferences: { codex: { featureValues: { service_tier: "priority" } } },
      }),
    ).toEqual({
      provider: "codex",
      providerPreferences: { codex: { options: { service_tier: "priority" } } },
    });
  });

  it("reads a remembered Codex fast_mode as the service tier it meant, so the draft shows Fast", () => {
    expect(
      parseFormPreferences({
        provider: "codex",
        providerPreferences: {
          codex: { options: { fast_mode: true, sandbox_mode: "read-only" } },
          claude: { options: { fast_mode: true } },
        },
      }),
    ).toEqual({
      provider: "codex",
      providerPreferences: {
        codex: { options: { service_tier: "fast", sandbox_mode: "read-only" } },
        claude: { options: { fast_mode: true } },
      },
    });

    expect(
      parseFormPreferences({
        providerPreferences: { codex: { featureValues: { fast_mode: false } } },
      }),
    ).toEqual({ providerPreferences: { codex: { options: { service_tier: "default" } } } });

    // A tier already remembered wins over the key it replaced.
    expect(
      parseFormPreferences({
        providerPreferences: { codex: { options: { fast_mode: true, service_tier: "default" } } },
      }),
    ).toEqual({ providerPreferences: { codex: { options: { service_tier: "default" } } } });
  });

  it("keeps options that are not booleans or strings, such as a profile's sandbox settings", () => {
    const options = {
      sandbox_workspace_write: { network_access: true, writable_roots: ["/tmp"] },
      max_turns: 3,
    };

    expect(
      parseFormPreferences({ provider: "codex", providerPreferences: { codex: { options } } }),
    ).toEqual({ provider: "codex", providerPreferences: { codex: { options } } });
  });

  it("rejects unknown persisted fields outside the explicit legacy shape", () => {
    expect(parseFormPreferences({ provider: "codex", surprise: true })).toEqual({});
  });

  it("persists and reloads the workspace isolation choice", async () => {
    const storage = new FakeCreateAgentPreferenceStorage();
    const preferences = new CreateAgentPreferencesService(storage);

    const save = preferences.update({ isolation: "worktree" });
    await storage.nextWrite();
    storage.finishOldestWrite();
    await save;

    expect(storage.savedPreferences()).toEqual({ isolation: "worktree" });
    expect(await new CreateAgentPreferencesService(storage).load()).toEqual({
      isolation: "worktree",
    });
  });

  it("preserves legacy favourites across preference writes until host migration", async () => {
    const favoriteModels = [{ provider: "claude", modelId: "opus" }];
    const storage = new FakeCreateAgentPreferenceStorage({ stored: { favoriteModels } });
    const preferences = new CreateAgentPreferencesService(storage);

    const save = preferences.update({ isolation: "worktree" });
    await storage.nextWrite();
    storage.finishOldestWrite();
    await save;

    expect(storage.savedPreferences()).toEqual({ favoriteModels, isolation: "worktree" });
  });

  it("treats stored preferences without an isolation choice as undefined", () => {
    expect(parseFormPreferences({ provider: "codex" }).isolation).toBeUndefined();
  });

  it("rejects an unknown isolation value as invalid stored preferences", () => {
    expect(parseFormPreferences({ provider: "codex", isolation: "sandbox" })).toEqual({});
  });

  it("persists and reloads a terminal launch target", async () => {
    const storage = new FakeCreateAgentPreferenceStorage();
    const preferences = new CreateAgentPreferencesService(storage);

    const save = preferences.update({ launchTarget: { kind: "terminal", profileId: "claude" } });
    await storage.nextWrite();
    storage.finishOldestWrite();
    await save;

    expect(storage.savedPreferences()).toEqual({
      launchTarget: { kind: "terminal", profileId: "claude" },
    });
    expect(await new CreateAgentPreferencesService(storage).load()).toEqual({
      launchTarget: { kind: "terminal", profileId: "claude" },
    });
  });

  it("treats stored preferences without a launch target as undefined, defaulting to chat", () => {
    expect(parseFormPreferences({ provider: "codex" }).launchTarget).toBeUndefined();
  });

  it("rejects a terminal launch target missing a profileId as invalid stored preferences", () => {
    expect(parseFormPreferences({ launchTarget: { kind: "terminal" } })).toEqual({});
  });

  it("rejects an unknown launch target kind as invalid stored preferences", () => {
    expect(parseFormPreferences({ launchTarget: { kind: "shell" } })).toEqual({});
  });
});
