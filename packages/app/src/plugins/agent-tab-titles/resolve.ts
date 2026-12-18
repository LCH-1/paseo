import type {
  PluginAgentTabTitleContext,
  PluginAgentTabTitleResult,
} from "@getpaseo/plugin/client";
import type { InstalledPlugin } from "../types";
import type { WorkspaceTitleSource } from "@/hooks/use-settings";
import type { Agent, WorkspaceDescriptor } from "@/stores/session-store";
import { resolveWorkspaceMapKeyByIdentity } from "@/utils/workspace-identity";
import { resolveSidebarWorkspacePrimaryLabel } from "@/components/sidebar/sidebar-workspace-title";
import type { PanelDescriptor } from "@/panels/panel-registry";

type TitleInstallation = Pick<
  InstalledPlugin,
  "id" | "serverId" | "lifetime" | "agentTabTitleResolvers"
>;

type TitleAgent = Pick<Agent, "workspaceId"> &
  Partial<Pick<Agent, "title" | "archivedAt" | "parentAgentId">>;

interface TitleSession {
  agents: ReadonlyMap<string, TitleAgent>;
  agentDetails: ReadonlyMap<string, TitleAgent>;
  workspaces: Map<string, WorkspaceDescriptor>;
}

type TitleContext = Omit<PluginAgentTabTitleContext, "sidebarLabel" | "projectLabel">;

const rootTitlesByDirectory = new WeakMap<
  TitleSession["agents"],
  Map<string, Map<string, string | undefined>>
>();

function workspaceRootTitles(agents: TitleSession["agents"], workspaceId: string) {
  let index = rootTitlesByDirectory.get(agents);
  if (!index) {
    index = new Map();
    for (const [id, agent] of agents) {
      if (!agent.workspaceId || agent.archivedAt || agent.parentAgentId) continue;
      let titles = index.get(agent.workspaceId);
      if (!titles) {
        titles = new Map();
        index.set(agent.workspaceId, titles);
      }
      titles.set(id, agent.title?.trim());
    }
    rootTitlesByDirectory.set(agents, index);
  }
  return index.get(workspaceId);
}

export function applyAgentTabTitle(
  descriptor: PanelDescriptor,
  replacement: PluginAgentTabTitleResult,
): PanelDescriptor {
  if (replacement === null) return descriptor;
  const titleLines = typeof replacement === "string" ? undefined : replacement;
  const label =
    typeof replacement === "string"
      ? replacement
      : `${replacement.primaryLabel}-${replacement.secondaryLabel}`;
  return { ...descriptor, label, tooltip: label, titleLines, titleState: "ready" };
}

function selectAgentTabWorkspace(input: {
  session: TitleSession | undefined;
  context: TitleContext;
}): WorkspaceDescriptor | null {
  const { session, context } = input;
  if (!session) return null;
  const agent = session.agents.get(context.agentId) ?? session.agentDetails.get(context.agentId);
  if (agent?.workspaceId !== context.workspaceId) return null;
  const workspaceKey = resolveWorkspaceMapKeyByIdentity({
    workspaces: session.workspaces,
    workspaceId: context.workspaceId,
  });
  if (workspaceKey === null) return null;
  const workspace = session.workspaces.get(workspaceKey);
  if (!workspace || workspace.id !== context.workspaceId) return null;
  return workspace;
}

export function selectAgentTabProjectLabel(input: {
  session: TitleSession | undefined;
  context: TitleContext;
}): string | null {
  const workspace = selectAgentTabWorkspace(input);
  return workspace?.projectCustomName ?? workspace?.projectDisplayName ?? null;
}

export function selectAgentTabSidebarLabel(input: {
  session: TitleSession | undefined;
  context: TitleContext;
  workspaceTitleSource: WorkspaceTitleSource;
}): string | null {
  const workspace = selectAgentTabWorkspace(input);
  if (workspace === null) return null;
  const workspaceLabel = resolveSidebarWorkspacePrimaryLabel({
    workspace: {
      name: workspace.name,
      currentBranch: workspace.gitRuntime?.currentBranch ?? null,
    },
    workspaceTitleSource: input.workspaceTitleSource,
  });
  if (!input.session || input.context.subagentId) return workspaceLabel;

  const titles = workspaceRootTitles(input.session.agents, workspace.id);
  const { agentId } = input.context;
  if (!titles || titles.size < 2 || !titles.has(agentId)) return workspaceLabel;

  const title = titles.get(agentId);
  const duplicate = [...titles].some(([id, peerTitle]) => id !== agentId && peerTitle === title);
  const conversationLabel =
    title && !duplicate ? title : [agentId.slice(0, 8), title].filter(Boolean).join(" · ");
  return `${conversationLabel} · ${workspaceLabel.trim()}`;
}

function compareId(left: { id: string }, right: { id: string }): number {
  if (left.id < right.id) return -1;
  if (left.id > right.id) return 1;
  return 0;
}

function readTitleLines(label: unknown): PluginAgentTabTitleResult {
  if (label === null || typeof label !== "object") return null;
  const primaryLabel: unknown = Reflect.get(label, "primaryLabel");
  const secondaryLabel: unknown = Reflect.get(label, "secondaryLabel");
  if (
    typeof primaryLabel !== "string" ||
    primaryLabel.length === 0 ||
    typeof secondaryLabel !== "string" ||
    secondaryLabel.length === 0
  ) {
    return null;
  }
  return { primaryLabel, secondaryLabel };
}

export function resolveAgentTabTitle(
  installations: readonly TitleInstallation[],
  context: PluginAgentTabTitleContext,
): PluginAgentTabTitleResult {
  const owned = installations.filter(
    (installation) =>
      installation.serverId === context.serverId && !installation.lifetime.signal.aborted,
  );
  owned.sort(compareId);
  for (const installation of owned) {
    const resolvers = [...(installation.agentTabTitleResolvers ?? [])].sort(compareId);
    for (const resolver of resolvers) {
      try {
        const label: unknown = resolver.resolve(Object.freeze({ ...context }));
        if (typeof label === "string" && label.length > 0) return label;
        const isThenable =
          label !== null &&
          typeof label === "object" &&
          typeof Reflect.get(label, "then") === "function";
        if (isThenable) {
          void Promise.resolve(label).catch((error: unknown) =>
            console.warn(
              `[Plugins] Agent tab title resolver must be synchronous: ${installation.serverId}/${installation.id}/${resolver.id}`,
              error,
            ),
          );
          continue;
        }
        const titleLines = readTitleLines(label);
        if (titleLines) return titleLines;
      } catch (error) {
        console.warn(
          `[Plugins] Agent tab title resolver failed: ${installation.serverId}/${installation.id}/${resolver.id}`,
          error,
        );
      }
    }
  }
  return null;
}
