import { createHash } from "node:crypto";

import type { ToolCallTimelineItem } from "../../agent-sdk-types.js";
import type { CodexRolloutStamp } from "./rollout-history.js";

/**
 * What a Codex session keeps from reading a thread's history, apart from the replay itself: the
 * rewind point of every user message, the sub-agent routes, and the newest root turn.
 *
 * Opening a closed chat reads its history; sending to it afterwards resumed the thread and read
 * the root thread and every sub-agent thread again through app-server, only to rebuild these.
 * A session of the same provider client that resumes the thread unchanged takes them from here:
 * the root thread/resume answer must have the same shape, and every sub-agent thread's rollout
 * must still be as it was read, since another client can continue a sub-agent thread on its own.
 */
export interface CodexHistoryIndex {
  /** The root thread's turns as {@link codexThreadShape} describes them. */
  readonly rootShape: string;
  /** The root thread's first turn; a later answer that starts with it left no older turn out. */
  readonly firstTurnId: string | null;
  readonly latestTurnId: string | null;
  /** Each user message of the root timeline in order, with the turn it opened. */
  readonly userMessageTurns: ReadonlyArray<CodexUserMessageTurn>;
  /** Each sub-agent registration of the history read, in the order it was made. */
  readonly subAgentRegistrations: ReadonlyArray<CodexSubAgentRegistration>;
}

export interface CodexUserMessageTurn {
  readonly messageId: string | undefined;
  readonly providerTurnId: string | undefined;
}

export interface CodexSubAgentRegistration {
  readonly childThreadId: string;
  readonly toolCall: ToolCallTimelineItem;
  readonly parentCallId: string | null;
  readonly parentSubagentId: string | null;
  /**
   * The sub-agent thread's own rollout as it stood before it was read, or null when it was read
   * through app-server and nothing vouches that it has not grown since. A sub-agent thread that
   * another client reverts goes on in a new rollout this does not see; only the routes of its
   * newer sub-agents' live events would be missing then, never the timeline.
   */
  readonly rollout: CodexRolloutStamp | null;
}

/**
 * Identifies a thread's turns by id, item count and status. Rollout history only appends turns,
 * appends items to a turn or settles its status, so two answers with the same shape list the
 * same items.
 */
export function codexThreadShape(
  turns: ReadonlyArray<{ record: Record<string, unknown>; items: readonly unknown[] }>,
): string {
  const hash = createHash("sha256");
  for (const { record, items } of turns) {
    hash.update(`${String(record.id)}\u0000${items.length}\u0000${String(record.status)}\n`);
  }
  return hash.digest("hex");
}

const DEFAULT_CAPACITY = 16;

/** The latest index of each thread a provider client read, oldest dropped first. */
export class CodexHistoryIndexCache {
  private readonly entries = new Map<string, CodexHistoryIndex>();

  constructor(private readonly capacity: number = DEFAULT_CAPACITY) {}

  static key(input: { codexHome: string; cwd: string | null; threadId: string }): string {
    return JSON.stringify([input.codexHome, input.cwd, input.threadId]);
  }

  get(key: string): CodexHistoryIndex | undefined {
    return this.entries.get(key);
  }

  set(key: string, index: CodexHistoryIndex): void {
    this.entries.delete(key);
    this.entries.set(key, index);
    while (this.entries.size > this.capacity) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }
}
