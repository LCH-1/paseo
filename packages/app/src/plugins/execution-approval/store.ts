import {
  loadPluginExecutionApprovals,
  loadPluginExecutionBypass,
  savePluginExecutionApprovals,
  savePluginExecutionBypass,
  type PluginExecutionApprovalStorage,
  type PluginExecutionDecision,
  type StoredPluginExecutionApprovals,
} from "./storage";

export interface PluginExecutionApprovalRequest {
  /** Monotonic ID so an answer for an older prompt can never answer a newer one. */
  id: number;
  serverId: string;
  pluginId: string;
}

export interface PluginExecutionApprovalQueueState {
  /** The prompt currently at the front of the queue, or null when idle. */
  current: PluginExecutionApprovalRequest | null;
  /** Number of prompts waiting in the queue, including `current`. */
  pendingCount: number;
  /** 1-based position in the active review batch, or 0 when idle. */
  step: number;
  /** Total prompts in the active review batch, or 0 when idle. */
  totalInBatch: number;
}

const IDLE_QUEUE_STATE: PluginExecutionApprovalQueueState = {
  current: null,
  pendingCount: 0,
  step: 0,
  totalInBatch: 0,
};

function pluginKey(serverId: string, pluginId: string): string {
  return `${serverId}\0${pluginId}`;
}

/**
 * Owns per-host client plugin execution consent and the sequential review queue.
 *
 * Decisions persist across reloads and reconnects keyed by `(serverId, pluginId)`.
 * Unreviewed and unhydrated entries fail closed so no client bundle can execute
 * before explicit user approval.
 */
export class PluginExecutionApprovals {
  private readonly decisions = new Map<string, Map<string, PluginExecutionDecision>>();
  private readonly queue: PluginExecutionApprovalRequest[] = [];
  private readonly listeners = new Set<() => void>();
  private queueState: PluginExecutionApprovalQueueState = IDLE_QUEUE_STATE;
  private nextRequestId = 1;
  private completedInBatch = 0;
  private hydrated = false;
  private readFailed = false;
  private readonly verified = new Map<string, Map<string, string>>();
  private bypass = false;
  private loadPromise: Promise<void> | null = null;
  /** Local edits recorded before storage hydration finishes win over older stored entries. */
  private readonly preHydrationOverrides = new Map<string, PluginExecutionDecision | null>();
  private readonly preHydrationClearedHosts = new Set<string>();
  private preHydrationBypass: boolean | null = null;
  private persistChain: Promise<void> = Promise.resolve();
  private persistPending = false;
  private bypassPersistChain: Promise<void> = Promise.resolve();
  private bypassWriteGeneration = 0;
  private bypassPersistDirty = false;

  constructor(private readonly storage: PluginExecutionApprovalStorage) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  isHydrated(): boolean {
    return this.hydrated;
  }

  load(): Promise<void> {
    if (this.hydrated) return Promise.resolve();
    this.loadPromise ??= this.hydrate();
    return this.loadPromise;
  }

  getQueueState = (): PluginExecutionApprovalQueueState => this.queueState;

  isBypassEnabled(): boolean {
    return this.bypass;
  }

  /** Returns `null` before storage hydrates unless modified locally so switches avoid flashing. */
  getBypassState = (): boolean | null =>
    !this.hydrated && this.preHydrationBypass === null ? null : this.bypass;

  /** True while turning bypass off is enforced in memory but removing the saved flag failed. */
  isBypassDisableUnsaved = (): boolean => this.bypassPersistDirty;

  setBypassEnabled(enabled: boolean): Promise<void> {
    const previous = this.bypass;
    const recordedPreHydration = !this.hydrated && this.preHydrationBypass !== enabled;
    if (!this.hydrated) {
      this.preHydrationBypass = enabled;
    }
    this.bypass = enabled;
    const removedPending = enabled ? this.pruneQueue(() => true) : false;
    if (
      previous === enabled &&
      !removedPending &&
      !recordedPreHydration &&
      !this.bypassPersistDirty
    ) {
      return Promise.resolve();
    }
    this.publish();
    const generation = ++this.bypassWriteGeneration;
    const run = this.bypassPersistChain.then(async () => {
      if (generation !== this.bypassWriteGeneration) return undefined;
      await savePluginExecutionBypass(this.storage, enabled);
      if (generation === this.bypassWriteGeneration && this.bypassPersistDirty) {
        this.bypassPersistDirty = false;
        this.publish();
      }
      return undefined;
    });
    this.bypassPersistChain = run.catch(() => undefined);
    return run.catch((error) => {
      console.warn("[Plugins] Failed to save client execution approval bypass", error);
      if (generation === this.bypassWriteGeneration) {
        if (enabled) {
          // Enabling bypass failed to persist; roll back to fail-closed.
          this.bypass = false;
          if (!this.hydrated) {
            this.preHydrationBypass = false;
          }
          this.bypassPersistDirty = false;
          this.publish();
        } else {
          // Disabling bypass stays enforced in memory; mark dirty so a retry persists cleanly.
          this.bypassPersistDirty = true;
          this.publish();
        }
      }
      throw error;
    });
  }

  getDecision(serverId: string, pluginId: string): PluginExecutionDecision | null {
    return this.decisions.get(serverId)?.get(pluginId) ?? null;
  }

  getEffectiveDecision(serverId: string, pluginId: string): PluginExecutionDecision | null {
    return this.bypass
      ? null
      : (this.getDecision(serverId, pluginId) ??
          (this.verified.get(serverId)?.has(pluginId) ? "approved" : null));
  }

  getDecidedPluginIds(serverId: string): string[] {
    const hostMap = this.decisions.get(serverId);
    return hostMap ? [...hostMap.keys()] : [];
  }

  isApproved(serverId: string, pluginId: string, bundle?: string | null): boolean {
    if (!this.hydrated) {
      if (this.preHydrationBypass === true) {
        return true;
      }
      if (!this.preHydrationOverrides.has(pluginKey(serverId, pluginId))) {
        return false;
      }
      return this.getDecision(serverId, pluginId) === "approved";
    }
    if (this.bypass) {
      return true;
    }
    const decision = this.getDecision(serverId, pluginId);
    if (decision !== null) return decision === "approved";
    return !!bundle && this.verified.get(serverId)?.get(pluginId) === bundle;
  }

  /**
   * Aligns queued prompts for `serverId` with the host's current compatible client plugins.
   * Plugins no longer present are pruned; unreviewed plugins are enqueued in arrival order.
   */
  reconcileHostPlugins(
    serverId: string,
    pluginIds: readonly string[],
    bundles?: ReadonlyMap<string, string>,
  ): void {
    if (!this.hydrated) return;
    const previous = this.verified.get(serverId);
    const verified = new Map<string, string>();
    if (!this.readFailed && bundles) {
      for (const id of pluginIds) {
        const bundle = bundles.get(id);
        if (bundle) verified.set(id, bundle);
      }
    }
    if (verified.size) this.verified.set(serverId, verified);
    else this.verified.delete(serverId);
    const visibilityChanged =
      (previous?.size ?? 0) !== verified.size ||
      Array.from(verified.keys()).some((id) => !previous?.has(id));
    if (this.bypass) {
      if (this.pruneQueue((item) => item.serverId === serverId)) {
        this.publish();
      }
      return;
    }
    const activeIds = new Set(pluginIds);
    let changed =
      this.pruneQueue(
        (item) =>
          item.serverId === serverId &&
          (!activeIds.has(item.pluginId) || verified.has(item.pluginId)),
      ) || visibilityChanged;
    for (const pluginId of pluginIds) {
      if (this.getEffectiveDecision(serverId, pluginId) !== null) continue;
      if (this.queue.some((item) => item.serverId === serverId && item.pluginId === pluginId)) {
        continue;
      }
      this.queue.push({ id: this.nextRequestId++, serverId, pluginId });
      changed = true;
    }
    if (changed) {
      this.publish();
    }
  }

  /** Answers the active prompt with `requestId`; answers for any other ID are ignored. */
  answer(requestId: number, decision: PluginExecutionDecision): void {
    const current = this.queue[0];
    if (!current || current.id !== requestId) return;
    this.queue.shift();
    if (this.queue.length > 0) {
      this.completedInBatch += 1;
    } else {
      this.completedInBatch = 0;
    }
    this.recordDecision(current.serverId, current.pluginId, decision);
    this.schedulePersist();
    this.publish();
  }

  /**
   * Declines every remaining queued prompt and empties the queue so dismissing the
   * modal or bottom sheet always closes cleanly on every platform.
   */
  dismissQueue(): void {
    if (this.queue.length === 0) return;
    const remaining = this.queue.splice(0);
    this.completedInBatch = 0;
    for (const item of remaining) {
      this.recordDecision(item.serverId, item.pluginId, "declined");
    }
    this.schedulePersist();
    this.publish();
  }

  /** Directly records a user decision (e.g. Allow or Block from Settings -> Plugins). */
  setDecision(serverId: string, pluginId: string, decision: PluginExecutionDecision): void {
    const previous = this.getDecision(serverId, pluginId);
    const removedPending = this.pruneQueue(
      (item) => item.serverId === serverId && item.pluginId === pluginId,
    );
    if (previous === decision && !removedPending) return;
    this.recordDecision(serverId, pluginId, decision);
    this.schedulePersist();
    this.publish();
  }

  /** Clears a plugin's saved decision and any pending prompt (e.g. after explicit uninstall). */
  clearPlugin(serverId: string, pluginId: string): void {
    const removedVerified = this.verified.get(serverId)?.delete(pluginId);
    const hadDecision = this.removeDecision(serverId, pluginId);
    const removedPending = this.pruneQueue(
      (item) => item.serverId === serverId && item.pluginId === pluginId,
    );
    if (!removedVerified && !hadDecision && !removedPending) return;
    this.schedulePersist();
    this.publish();
  }

  /**
   * Clears saved decisions and pending prompts for plugins no longer present in the host's
   * installed plugin list (e.g. uninstalled via CLI or another client). Disabled plugins stay
   * in `installedPluginIds` and keep their decisions.
   */
  pruneHostPlugins(serverId: string, installedPluginIds: readonly string[]): void {
    if (!this.hydrated) return;
    const installed = new Set(installedPluginIds);
    const bundles = this.verified.get(serverId);
    for (const id of bundles?.keys() ?? []) if (!installed.has(id)) bundles?.delete(id);
    let hadDecision = false;
    const hostMap = this.decisions.get(serverId);
    if (hostMap) {
      for (const pluginId of hostMap.keys()) {
        if (!installed.has(pluginId) && this.removeDecision(serverId, pluginId)) {
          hadDecision = true;
        }
      }
    }
    const removedPending = this.pruneQueue(
      (item) => item.serverId === serverId && !installed.has(item.pluginId),
    );
    if (!hadDecision && !removedPending) return;
    this.schedulePersist();
    this.publish();
  }

  /** Drops transient queued prompts for a disconnected or unmounted host without forgetting trust. */
  clearHostPending(serverId: string): void {
    if (!this.pruneQueue((item) => item.serverId === serverId)) return;
    this.publish();
  }

  /** Clears all persisted decisions and pending prompts for a removed or re-keyed host. */
  clearHost(serverId: string): void {
    if (!this.hydrated) {
      this.preHydrationClearedHosts.add(serverId);
      for (const key of this.preHydrationOverrides.keys()) {
        if (key.startsWith(`${serverId}\0`)) {
          this.preHydrationOverrides.delete(key);
        }
      }
    }
    const hadDecisions = this.decisions.delete(serverId) || this.verified.has(serverId);
    this.verified.delete(serverId);
    const removedPending = this.pruneQueue((item) => item.serverId === serverId);
    if (!hadDecisions && !removedPending) return;
    this.schedulePersist();
    this.publish();
  }

  /** Waits for any queued storage writes to settle; useful in tests. */
  flushPersistence(): Promise<void> {
    return Promise.all([this.persistChain, this.bypassPersistChain]).then(() => undefined);
  }

  private async hydrate(): Promise<void> {
    const [loaded, loadedBypass] = await Promise.all([
      loadPluginExecutionApprovals(this.storage).catch((error) => {
        this.readFailed = true;
        console.warn("[Plugins] Failed to load client execution approvals", error);
        return {} as StoredPluginExecutionApprovals;
      }),
      loadPluginExecutionBypass(this.storage).catch((error) => {
        console.warn("[Plugins] Failed to load client execution approval bypass", error);
        return false;
      }),
    ]);
    for (const [serverId, entries] of Object.entries(loaded)) {
      if (this.preHydrationClearedHosts.has(serverId)) continue;
      for (const [pluginId, decision] of Object.entries(entries)) {
        if (this.preHydrationOverrides.has(pluginKey(serverId, pluginId))) continue;
        this.writeDecisionToMap(serverId, pluginId, decision);
      }
    }
    this.bypass = this.preHydrationBypass ?? loadedBypass;
    const hadPreHydrationDecisionEdits =
      this.preHydrationOverrides.size > 0 || this.preHydrationClearedHosts.size > 0;
    this.preHydrationOverrides.clear();
    this.preHydrationClearedHosts.clear();
    this.preHydrationBypass = null;
    if (this.bypass) {
      this.pruneQueue(() => true);
    }
    this.hydrated = true;
    if (hadPreHydrationDecisionEdits) {
      this.schedulePersist();
    }
    this.publish();
  }

  private recordDecision(
    serverId: string,
    pluginId: string,
    decision: PluginExecutionDecision,
  ): void {
    if (!this.hydrated) {
      this.preHydrationOverrides.set(pluginKey(serverId, pluginId), decision);
    }
    this.writeDecisionToMap(serverId, pluginId, decision);
  }

  private writeDecisionToMap(
    serverId: string,
    pluginId: string,
    decision: PluginExecutionDecision,
  ): void {
    let hostMap = this.decisions.get(serverId);
    if (!hostMap) {
      hostMap = new Map();
      this.decisions.set(serverId, hostMap);
    }
    hostMap.set(pluginId, decision);
  }

  private removeDecision(serverId: string, pluginId: string): boolean {
    if (!this.hydrated) {
      this.preHydrationOverrides.set(pluginKey(serverId, pluginId), null);
    }
    const hostMap = this.decisions.get(serverId);
    if (!hostMap || !hostMap.delete(pluginId)) return false;
    if (hostMap.size === 0) {
      this.decisions.delete(serverId);
    }
    return true;
  }

  private pruneQueue(predicate: (item: PluginExecutionApprovalRequest) => boolean): boolean {
    let removed = false;
    for (let index = this.queue.length - 1; index >= 0; index -= 1) {
      if (predicate(this.queue[index]!)) {
        this.queue.splice(index, 1);
        removed = true;
      }
    }
    if (this.queue.length === 0) {
      this.completedInBatch = 0;
    }
    return removed;
  }

  private serializeDecisions(): StoredPluginExecutionApprovals {
    const serialized: StoredPluginExecutionApprovals = {};
    for (const [serverId, hostMap] of this.decisions) {
      if (hostMap.size === 0) continue;
      const entries: Record<string, PluginExecutionDecision> = {};
      for (const [pluginId, decision] of hostMap) {
        entries[pluginId] = decision;
      }
      serialized[serverId] = entries;
    }
    return serialized;
  }

  private schedulePersist(): void {
    if (!this.hydrated || this.persistPending) return;
    this.persistPending = true;
    this.persistChain = this.persistChain
      .then(async () => {
        while (this.persistPending) {
          this.persistPending = false;
          await savePluginExecutionApprovals(this.storage, this.serializeDecisions());
        }
        return undefined;
      })
      .catch((error) => {
        console.warn("[Plugins] Failed to save client execution approvals", error);
      });
  }

  private publish(): void {
    const current = this.queue[0] ?? null;
    const pendingCount = this.queue.length;
    const step = current ? this.completedInBatch + 1 : 0;
    const totalInBatch = current ? this.completedInBatch + pendingCount : 0;
    if (
      this.queueState.current !== current ||
      this.queueState.pendingCount !== pendingCount ||
      this.queueState.step !== step ||
      this.queueState.totalInBatch !== totalInBatch
    ) {
      this.queueState = current ? { current, pendingCount, step, totalInBatch } : IDLE_QUEUE_STATE;
    }
    for (const listener of this.listeners) {
      listener();
    }
  }
}

// Compiled Suite clients for 0.21.6 and 0.12 hosts (Aster 0.3.38, Sync 0.6.11/13/14, Tabs 1.0.47/48).
// Legacy bundling includes relative paths. Keep both verified builds during the rolling upgrade.
// Never grant persistent ID-based permission from these pins or trust a host-supplied digest.
const suitePins = new Map<string, readonly string[]>([
  [
    "aster",
    [
      "cba530ef27b957563fa7149d6de903875b1935225b54eff06e81a4ed78dfbabf",
      "ec79bf40d12cfc62c209bc1988ae34be00cf73bf12e9d0d24fdbb112bf944e9a",
      "093eba899560ff2e09b61971efa089167ee23edb1ac320c863550b3bd24f9a27",
      "4aca33b7c5ce97d1c61ff4c82858dd5e4846794ed1cfb6b6cb8701ae90cba8b0",
    ],
  ],
  [
    "settings-sync",
    [
      "0eac331cf1b2731bcb75e7415cb030c3f652471d6d161282443bddfae3525e1f",
      "fd8ded120c4e04fbc1757ff79799493f690e1a0ee8e7e62685bb09a3fe3b723c",
      "ee8b48cf0d5efe4421379c159df56a0adac6bb790a540291b9cd94aac498a94a",
      "6a382920dfeb94938b5b2e35db311fcff5bcc3d231e20dec3447a56eaa8b4d09",
      "37ed0fd50c87605dccd0d73634431debb3c3b64e77420a883d65504b01d60ef0",
    ],
  ],
  [
    "terminal-tabs",
    [
      "c5e01283ac801ad68c76f0464cf226babdc1bd1d975f19ae1aa1534516dfaa67",
      "edd32b33d94c14408cd3cddce53098a43f8e070f1d1a5e1e9e4ef027c1fae520",
      "646fc63d4b4e3add59ff7c57f9bb143b4c546df1c995b0599ab658ff3f9cb693",
      "bca1418edcafd49678ec68194664a42ab04e715c227a3a7654e5526a05f1293b",
      "5d4ef15de045b52900d3210ebee05079b97d3fc1c1d52091ad6b9762b2fa106b",
      "11f735631e91b70e85fa65b5795d0e5150b56db58709aaf10d617600f0338ad4",
      "50deb6cbf639523b2c4bafe27a1bd0f39a63ea0af5e3bcf53884b3c931d1c0f6",
    ],
  ],
]);
export async function verifySuiteClients(
  catalog: readonly { id: string; clientBundle?: string | null }[],
) {
  const verified = new Map<string, string>();
  if (!globalThis.crypto?.subtle) return verified;
  await Promise.all(
    Array.from(suitePins, async ([id, pins]) => {
      const matches = catalog.filter((entry) => entry.id === id);
      const code = matches[0]?.clientBundle;
      if (matches.length !== 1 || !code) return;
      try {
        const bytes = await globalThis.crypto.subtle.digest(
          "SHA-256",
          new TextEncoder().encode(code),
        );
        const digest = Array.from(new Uint8Array(bytes), (b) =>
          b.toString(16).padStart(2, "0"),
        ).join("");
        if (pins.includes(digest)) verified.set(id, code);
      } catch (error) {
        console.warn("[Plugins] Suite client verification unavailable", error);
      }
    }),
  );
  return verified;
}
