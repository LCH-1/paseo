import { describe, expect, it } from "vitest";
import type { WSInboundMessage } from "../messages.js";
import {
  describeSlowRequestWorkspace,
  type KnownWorkspaceLookup,
  type KnownWorkspaceRecord,
} from "./slow-request-workspace.js";

type SessionRequest = Extract<WSInboundMessage, { type: "session" }>["message"];

function lookup(options: {
  byId?: Record<string, KnownWorkspaceRecord>;
  byDirectory?: Record<string, KnownWorkspaceRecord>;
  projects?: string[];
  fails?: boolean;
}): KnownWorkspaceLookup {
  const fail = () => {
    if (options.fails) throw new Error("registry unreadable");
  };
  return {
    get: async (id) => (fail(), options.byId?.[id] ?? null),
    forDirectory: async (cwd) => (fail(), options.byDirectory?.[cwd] ?? null),
    hasProject: async (id) => (fail(), options.projects?.includes(id) ?? false),
    countProjects: async () => (fail(), options.projects?.length ?? 0),
  };
}

function request(fields: Record<string, unknown>): SessionRequest {
  return { requestId: "r1", ...fields } as unknown as SessionRequest;
}

const payroll = { workspaceId: "wks_0011aabb", projectId: "prj_0099ccdd" };

describe("describeSlowRequestWorkspace", () => {
  it("names a workspace the request names by id, and only when the registry knows it", async () => {
    const workspaces = lookup({ byId: { [payroll.workspaceId]: payroll } });

    expect(
      await describeSlowRequestWorkspace(
        request({ type: "archive_workspace_request", workspaceId: payroll.workspaceId }),
        workspaces,
      ),
    ).toEqual(payroll);
    expect(
      await describeSlowRequestWorkspace(
        request({ type: "archive_workspace_request", workspaceId: "My payroll workspace" }),
        workspaces,
      ),
    ).toEqual({});
  });

  it("falls back to the directory when a named workspace id is unknown", async () => {
    const workspaces = lookup({ byDirectory: { "/home/someone/payroll": payroll } });

    expect(
      await describeSlowRequestWorkspace(
        request({
          type: "checkout_status_request",
          workspaceId: "wks_gone",
          cwd: "/home/someone/payroll",
        }),
        workspaces,
      ),
    ).toEqual(payroll);
  });

  it("names a registered project and leaves a client-chosen one out", async () => {
    const workspaces = lookup({ projects: ["prj_known"] });

    expect(
      await describeSlowRequestWorkspace(
        request({ type: "project.icon.get.request", projectId: "prj_known" }),
        workspaces,
      ),
    ).toEqual({ projectId: "prj_known" });
    expect(
      await describeSlowRequestWorkspace(
        request({ type: "project.icon.get.request", projectId: "prj_unknown" }),
        workspaces,
      ),
    ).toEqual({});
  });

  // Ids that were ever stamped from a path must not carry it into the log.
  it("leaves out a registered id that is not shaped like a registry id", async () => {
    const workspaces = lookup({
      byDirectory: { "/srv/app": { workspaceId: "/srv/app", projectId: "C:\\Users\\someone" } },
    });

    expect(
      await describeSlowRequestWorkspace(
        request({ type: "checkout_status_request", cwd: "/srv/app" }),
        workspaces,
      ),
    ).toEqual({});
  });

  it("leaves the workspace unnamed when the registry cannot be read", async () => {
    const workspaces = lookup({ fails: true });

    expect(
      await describeSlowRequestWorkspace(
        request({ type: "checkout_status_request", cwd: "/home/someone/payroll" }),
        workspaces,
      ),
    ).toEqual({});
    expect(
      await describeSlowRequestWorkspace(request({ type: "project.list.request" }), workspaces),
    ).toEqual({});
  });
});
