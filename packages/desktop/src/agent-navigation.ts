import { randomUUID } from "node:crypto";
import { parseAgentDeepLink, type AgentDeepLinkTarget } from "@getpaseo/protocol/agent-deep-link";

export function parseAgentDeepLinkFromArgv(argv: string[]): AgentDeepLinkTarget | null {
  for (const arg of argv) {
    const target = parseAgentDeepLink(arg);
    if (target) {
      return target;
    }
  }
  return null;
}

export class AgentNavigationInbox {
  private readonly readyWindows = new Set<number>();
  private readonly pendingByWindow = new Map<number, AgentDeepLinkTarget>();

  windowLoading(webContentsId: number): void {
    this.readyWindows.delete(webContentsId);
  }

  windowReady(webContentsId: number): AgentDeepLinkTarget | null {
    this.readyWindows.add(webContentsId);
    const pending = this.pendingByWindow.get(webContentsId) ?? null;
    this.pendingByWindow.delete(webContentsId);
    return pending;
  }

  deliverOrQueue(webContentsId: number, target: AgentDeepLinkTarget): AgentDeepLinkTarget | null {
    if (this.readyWindows.has(webContentsId)) {
      return target;
    }
    this.pendingByWindow.set(webContentsId, target);
    return null;
  }

  removeWindow(webContentsId: number): void {
    this.readyWindows.delete(webContentsId);
    this.pendingByWindow.delete(webContentsId);
  }
}

export class AgentProjectLookup {
  private readonly pending = new Map<
    string,
    {
      ready(senderId: number): void;
      reply(senderId: number, workspaceId: unknown): void;
    }
  >();

  find(
    candidates: Array<{ id: number; probe: (requestId: string) => void }>,
    timeoutMs = 1800,
  ): Promise<{ id: number; workspaceId: string } | null> {
    if (candidates.length === 0) return Promise.resolve(null);
    const requestId = randomUUID();
    const remaining = new Map(candidates.map(({ id, probe }) => [id, probe]));
    type Match = { id: number; workspaceId: string } | null;
    let resolve!: (result: Match) => void;
    const promise = new Promise<Match>((settle) => {
      resolve = settle;
    });
    const finish = (result: Match) => {
      if (!this.pending.delete(requestId)) return;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    const reply = (senderId: number, workspaceId: unknown) => {
      if (!remaining.delete(senderId)) return;
      if (typeof workspaceId === "string" && workspaceId.trim()) {
        finish({ id: senderId, workspaceId: workspaceId.trim() });
      } else if (remaining.size === 0) {
        finish(null);
      }
    };
    const ready = (senderId: number) => {
      const probe = remaining.get(senderId);
      if (!probe || !this.pending.has(requestId)) return;
      try {
        probe(requestId);
      } catch {
        // This window can close after native window enumeration.
        reply(senderId, null);
      }
    };
    this.pending.set(requestId, { ready, reply });
    for (const candidate of candidates) ready(candidate.id);
    return promise;
  }

  report(senderId: number, requestId: unknown, workspaceId: unknown): void {
    if (typeof requestId === "string") this.pending.get(requestId)?.reply(senderId, workspaceId);
  }

  windowReady(senderId: number): void {
    for (const request of this.pending.values()) request.ready(senderId);
  }
}
