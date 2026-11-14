import type { WSInboundMessage } from "../messages.js";

type SessionRequest = Extract<WSInboundMessage, { type: "session" }>["message"];

/** A workspace the daemon has registered, named by its ids alone. */
export interface KnownWorkspaceRecord {
  workspaceId: string;
  projectId: string;
}

export interface KnownWorkspaceLookup {
  /** The registered workspace with exactly this id. */
  get(workspaceId: string): Promise<KnownWorkspaceRecord | null>;
  /** The registered workspace whose directory holds this path. */
  forDirectory(cwd: string): Promise<KnownWorkspaceRecord | null>;
  /** Whether a project with exactly this id is registered. */
  hasProject(projectId: string): Promise<boolean>;
  /** How many projects a project list answers with. */
  countProjects(): Promise<number>;
}

/** The workspace or project a slow request was aimed at, as its log line names it. */
export interface SlowRequestWorkspace {
  workspaceId?: string;
  projectId?: string;
  /** A project list is aimed at every project; its line says how many there were. */
  projectCount?: number;
}

// Registry ids look like wks_<hex> and prj_<hex>; anything else, a path above all, stays out.
const REGISTRY_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Names the workspace behind a slow request so its latency can be tied to one checkout. A request
 * names it by a directory, which is a path and never logged, or by an id the client chose: only
 * ids the daemon resolved from its own registry are returned.
 */
export async function describeSlowRequestWorkspace(
  request: SessionRequest,
  workspaces: KnownWorkspaceLookup,
): Promise<SlowRequestWorkspace> {
  try {
    if (request.type === "project.list.request") {
      return { projectCount: await workspaces.countProjects() };
    }
    const workspace = await resolveWorkspace(request, workspaces);
    if (workspace) return loggableWorkspace(workspace);
    const projectId = stringField(request, "projectId");
    if (projectId && isRegistryId(projectId) && (await workspaces.hasProject(projectId))) {
      return { projectId };
    }
  } catch {
    // The request already ran; a failed lookup only leaves the workspace unnamed.
  }
  return {};
}

async function resolveWorkspace(
  request: SessionRequest,
  workspaces: KnownWorkspaceLookup,
): Promise<KnownWorkspaceRecord | null> {
  const workspaceId = stringField(request, "workspaceId");
  if (workspaceId) {
    const workspace = await workspaces.get(workspaceId);
    if (workspace) return workspace;
  }
  const cwd = stringField(request, "cwd");
  return cwd ? workspaces.forDirectory(cwd) : null;
}

function loggableWorkspace(workspace: KnownWorkspaceRecord): SlowRequestWorkspace {
  return {
    ...(isRegistryId(workspace.workspaceId) ? { workspaceId: workspace.workspaceId } : {}),
    ...(isRegistryId(workspace.projectId) ? { projectId: workspace.projectId } : {}),
  };
}

function stringField(request: SessionRequest, field: string): string | undefined {
  const value = (request as Record<string, unknown>)[field];
  return typeof value === "string" && value.trim() ? value : undefined;
}

function isRegistryId(value: string): boolean {
  return REGISTRY_ID_PATTERN.test(value);
}
