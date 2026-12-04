import { Command } from "commander";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { runReloadCommand } from "./reload.js";
import { runDetachCommand } from "./detach.js";
import type { CommandOptions } from "../../output/index.js";

const client = vi.hoisted(() => ({
  fetchAgents: vi.fn(),
  fetchAgent: vi.fn(),
  refreshAgent: vi.fn(),
  detachAgent: vi.fn(),
  close: vi.fn(),
}));
vi.mock("../../utils/client.js", async (load) => ({
  ...(await load<typeof import("../../utils/client.js")>()),
  connectToDaemon: async () => client,
}));
const options = { daemonTarget: {} } as CommandOptions;
const command = new Command();
const page = (id: string, nextCursor: string | null = null) => ({
  entries: [{ agent: { id, title: "sample " + id } }],
  pageInfo: { nextCursor },
});

beforeEach(() => {
  vi.resetAllMocks();
  client.close.mockResolvedValue(undefined);
  client.refreshAgent.mockImplementation(async (agentId) => ({ agentId }));
});

describe.each([
  { name: "reload", run: runReloadCommand, action: client.refreshAgent },
  { name: "detach", run: runDetachCommand, action: client.detachAgent },
])("$name", ({ run, action }) => {
  it("finds an older agent and rejects ambiguous prefixes across pages", async () => {
    client.fetchAgents
      .mockResolvedValueOnce(page("old-a", "next"))
      .mockResolvedValueOnce(page("old-b"));
    await expect(run("old-", options, command)).rejects.toMatchObject({
      code: "AMBIGUOUS_AGENT_ID",
    });
    expect(action).not.toHaveBeenCalled();
    client.fetchAgents
      .mockResolvedValueOnce(page("old-a", "next"))
      .mockResolvedValueOnce(page("old-b"));
    await run("sample OLD-B", options, command);
    expect(action).toHaveBeenCalledExactlyOnceWith("old-b");
  });

  it("looks up an exact UUID without paging through unrelated agents", async () => {
    const id = "5f13a390-b6f8-4f3a-88a3-a5ccb77ec727";
    client.fetchAgent.mockResolvedValue({ agent: { id } });
    await run(id, options, command);
    expect(action).toHaveBeenCalledExactlyOnceWith(id);
    expect(client.fetchAgents).not.toHaveBeenCalled();
  });

  it("aborts on a repeated cursor before issuing a command", async () => {
    client.fetchAgents.mockResolvedValue(page("old-a", "unchanged"));
    await expect(run("other", options, command)).rejects.toBeDefined();
    expect(client.fetchAgents).toHaveBeenCalledTimes(2);
    expect(action).not.toHaveBeenCalled();
    expect(client.close).toHaveBeenCalledOnce();
  });
});
