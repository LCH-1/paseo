import { getIsElectron } from "@/constants/platform";

export interface AgentTabPresence {
  isOpen: boolean;
  lastClosedAt: number | null;
}
export interface RetainedAgentTab {
  serverId: string;
  workspaceId: string;
  agentId: string;
  tabId: string;
}
interface WorkspaceTabScope {
  serverId: string;
  workspaceId: string;
}
interface PresenceSource {
  read(serverId: string, agentId: string): AgentTabPresence;
  subscribe(listener: () => void): () => void;
  retain?(tab: RetainedAgentTab): void;
  cycle?(delta: 1 | -1): boolean;
  closeWorkspace?(workspace: WorkspaceTabScope): void;
}
let source: PresenceSource | null = null;
let release: (() => void) | null = null;
let revision = 0;
const listeners = new Set<() => void>();
function notify() {
  revision++;
  for (const listener of listeners) listener();
}

export const agentTabPresenceBridge = {
  // Older tab plugins listen on window. New ones let desktop keybindings handle
  // the event once, including shortcut overrides and embedded browser input.
  get handlesCtrlTab() {
    return getIsElectron();
  },
  canCycle(): boolean {
    return typeof source?.cycle === "function";
  },
  cycle(delta: 1 | -1): boolean {
    return source?.cycle?.(delta) ?? false;
  },
  closeWorkspace(workspace: WorkspaceTabScope): void {
    source?.closeWorkspace?.(workspace);
  },
  retain(tab: RetainedAgentTab): void {
    source?.retain?.(tab);
  },
  read(serverId: string, agentId: string): AgentTabPresence | null {
    return source?.read(serverId, agentId) ?? null;
  },
  getSnapshot: () => revision,
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  register(next: PresenceSource) {
    release?.();
    source = next;
    release = next.subscribe(notify);
    notify();
    return () => {
      if (source !== next) return;
      release?.();
      release = null;
      source = null;
      notify();
    };
  },
};
