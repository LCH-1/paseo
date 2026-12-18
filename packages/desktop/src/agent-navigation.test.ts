import { describe, expect, it } from "vitest";
import {
  InternalNavigationInbox,
  AgentProjectLookup,
  parseInternalLinkFromArgv,
} from "./agent-navigation.js";

describe("desktop agent navigation", () => {
  it("preserves the notification workspace and pin intent across renderer startup", () => {
    const inbox = new InternalNavigationInbox();
    const target = {
      kind: "agent" as const,
      serverId: "server-1",
      agentId: "agent-2",
      workspaceId: "wks-target",
      pin: true,
    };
    expect(inbox.deliverOrQueue(7, target)).toBeNull();
    expect(inbox.windowReady(7)).toEqual(target);
    expect(inbox.windowReady(7)).toBeNull();
  });
  it("finds an agent deep link among Electron launch arguments", () => {
    expect(
      parseInternalLinkFromArgv([
        "/Applications/Paseo.app/Contents/MacOS/Paseo",
        "--no-sandbox",
        "paseo://h/server-1/agent/agent-2",
      ]),
    ).toEqual({ kind: "agent", serverId: "server-1", agentId: "agent-2" });

    expect(parseInternalLinkFromArgv(["paseo", "paseo://h/server-1/workspace/ws-3"])).toEqual({
      kind: "workspace",
      serverId: "server-1",
      workspaceId: "ws-3",
    });

    expect(parseInternalLinkFromArgv(["paseo", "paseo://settings/general"])).toEqual({
      kind: "route",
      route: "/settings/general",
    });

    expect(parseInternalLinkFromArgv(["paseo", "paseo://pair#offer=secret"])).toBeNull();
  });

  it("holds navigation until the existing renderer is ready", () => {
    const inbox = new InternalNavigationInbox();
    const target = { kind: "agent" as const, serverId: "server-1", agentId: "agent-2" };

    expect(inbox.deliverOrQueue(7, target)).toBeNull();
    expect(inbox.windowReady(7)).toEqual(target);
    expect(inbox.deliverOrQueue(7, target)).toEqual(target);
  });

  it("returns only the newest navigation queued during startup", () => {
    const inbox = new InternalNavigationInbox();

    inbox.deliverOrQueue(7, { kind: "agent", serverId: "server-1", agentId: "agent-1" });
    inbox.deliverOrQueue(7, { kind: "route", route: "/sessions" });

    expect(inbox.windowReady(7)).toEqual({ kind: "route", route: "/sessions" });
    expect(inbox.windowReady(7)).toBeNull();
  });
});

describe("agent project lookup", () => {
  it("accepts the matching project window after unrelated windows say no", async () => {
    const lookup = new AgentProjectLookup();
    let requestId = "";
    const selected = lookup.find([
      {
        id: 1,
        probe: (id) => {
          requestId = id;
        },
      },
      { id: 2, probe: () => {} },
    ]);
    lookup.report(10, requestId, "unrelated");
    lookup.report(1, requestId, null);
    lookup.report(1, requestId, "duplicate");
    lookup.report(2, requestId, "workspace-2");
    await expect(selected).resolves.toEqual({ id: 2, workspaceId: "workspace-2" });
  });

  it("falls back when matching windows close or fail to answer", async () => {
    const lookup = new AgentProjectLookup();
    await expect(
      lookup.find(
        [
          {
            id: 1,
            probe: () => {
              throw new Error("window closed");
            },
          },
          { id: 2, probe: () => {} },
        ],
        1,
      ),
    ).resolves.toBeNull();
  });

  it("probes a restored window again when its project listener becomes ready", async () => {
    const lookup = new AgentProjectLookup();
    let deliveries = 0;
    const pending = lookup.find([
      {
        id: 7,
        probe: (requestId) => {
          if (++deliveries === 2) lookup.report(7, requestId, "restored-workspace");
        },
      },
    ]);
    lookup.windowReady(7);
    await expect(pending).resolves.toEqual({ id: 7, workspaceId: "restored-workspace" });
    lookup.windowReady(7);
    expect(deliveries).toBe(2);
  });
});
