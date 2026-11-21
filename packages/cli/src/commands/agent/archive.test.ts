import { describe, expect, it, vi } from "vitest";
import { PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import type { connectToDaemon } from "../../utils/client.js";
import { runArchiveCommandWithDeps, type AgentArchiveOptions } from "./archive.js";

const independentAgent = {
  id: "agent-1234",
  title: "Workspace conversation",
  archivedAt: null,
  status: "idle",
  labels: {},
};
const daemonTarget = {} as AgentArchiveOptions["daemonTarget"];

function fixture({ interactive = false, accepted = false, agent = independentAgent } = {}) {
  const client = {
    fetchAgents: vi.fn().mockResolvedValue({
      entries: [{ agent }],
      pageInfo: { nextCursor: null },
    }),
    archiveAgent: vi.fn().mockResolvedValue({ archivedAt: "2026-11-21T00:00:00Z" }),
    close: vi.fn().mockResolvedValue(undefined),
  };
  const deps = {
    connectToDaemon: vi.fn(
      async () => client as unknown as Awaited<ReturnType<typeof connectToDaemon>>,
    ),
    isInteractive: () => interactive,
    confirm: vi.fn().mockResolvedValue(accepted),
  };
  return {
    client,
    deps,
    archive: (id: string, options: Partial<AgentArchiveOptions> = {}) =>
      runArchiveCommandWithDeps(id, { daemonTarget, ...options }, deps),
  };
}

describe("agent archive", () => {
  it("does not archive an independent conversation from an unconfirmed CLI invocation", async () => {
    const { archive, client, deps } = fixture({
      agent: { ...independentAgent, status: "running" },
    });
    await expect(archive(independentAgent.id, { force: true })).rejects.toMatchObject({
      code: "ARCHIVE_CONFIRMATION_REQUIRED",
    });
    expect(deps.confirm).not.toHaveBeenCalled();
    expect(client.archiveAgent).not.toHaveBeenCalled();
    expect(client.close).toHaveBeenCalledOnce();
  });

  it("requires the full independent agent ID when using --yes", async () => {
    const { archive, client } = fixture();
    await expect(archive("agent-12", { yes: true })).rejects.toMatchObject({
      code: "FULL_AGENT_ID_REQUIRED",
    });
    expect(client.archiveAgent).not.toHaveBeenCalled();

    await expect(archive(independentAgent.id, { yes: true })).resolves.toMatchObject({
      data: { agentId: independentAgent.id, status: "archived" },
    });
    expect(client.archiveAgent).toHaveBeenCalledExactlyOnceWith(independentAgent.id);
  });

  it("rejects a shared ID prefix even when the matching agents are on different pages", async () => {
    const { archive, client } = fixture();
    client.fetchAgents
      .mockResolvedValueOnce({
        entries: [{ agent: independentAgent }],
        pageInfo: { nextCursor: "second-page" },
      })
      .mockResolvedValueOnce({
        entries: [{ agent: { ...independentAgent, id: "agent-1235" } }],
        pageInfo: { nextCursor: null },
      });
    await expect(archive("agent-123", { yes: true })).rejects.toMatchObject({
      code: "AMBIGUOUS_AGENT_ID",
    });
    expect(client.fetchAgents).toHaveBeenLastCalledWith(
      expect.objectContaining({
        page: { limit: 200, cursor: "second-page" },
      }),
    );
    expect(client.archiveAgent).not.toHaveBeenCalled();
  });

  it.each([true, false])("honors an interactive confirmation of %s", async (accepted) => {
    const { archive, client, deps } = fixture({ interactive: true, accepted });
    const result = archive(independentAgent.title);
    if (accepted) {
      await expect(result).resolves.toMatchObject({ data: { agentId: independentAgent.id } });
      expect(client.archiveAgent).toHaveBeenCalledExactlyOnceWith(independentAgent.id);
    } else {
      await expect(result).rejects.toMatchObject({ code: "ARCHIVE_CANCELLED" });
      expect(client.archiveAgent).not.toHaveBeenCalled();
    }
    expect(deps.confirm).toHaveBeenCalledWith(expect.stringContaining(independentAgent.id));
  });

  it("preserves delegated-agent cleanup without the independent-agent confirmation", async () => {
    const { archive, client, deps } = fixture({
      agent: { ...independentAgent, labels: { [PARENT_AGENT_ID_LABEL]: "parent-agent" } },
    });
    await archive(independentAgent.id);
    expect(deps.confirm).not.toHaveBeenCalled();
    expect(client.archiveAgent).toHaveBeenCalledExactlyOnceWith(independentAgent.id);
  });
});
