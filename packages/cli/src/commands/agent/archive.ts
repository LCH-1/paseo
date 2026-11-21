import { createInterface } from "node:readline/promises";
import { isDelegatedAgent } from "@getpaseo/protocol/agent-labels";
import type { Command } from "commander";
import { connectToDaemon, resolveAgentId } from "../../utils/client.js";
import type {
  CommandOptions,
  SingleResult,
  OutputSchema,
  CommandError,
} from "../../output/index.js";

/** Result type for agent archive command */
export interface AgentArchiveResult {
  agentId: string;
  status: "archived";
  archivedAt: string;
}

/** Schema for archive command output */
export const archiveSchema: OutputSchema<AgentArchiveResult> = {
  idField: "agentId",
  columns: [
    { header: "AGENT ID", field: "agentId" },
    { header: "STATUS", field: "status" },
    { header: "ARCHIVED AT", field: "archivedAt" },
  ],
};

export function addArchiveOptions(cmd: Command): Command {
  return cmd
    .description("Archive an agent (soft-delete)")
    .argument("<id>", "Agent ID, prefix, or name")
    .option("--force", "Force archive running agent (interrupts active run first)")
    .option("--yes", "Confirm archiving an independent agent by its full ID");
}

export interface AgentArchiveOptions extends CommandOptions {
  force?: boolean;
  yes?: boolean;
  host?: string;
}

export type AgentArchiveCommandResult = SingleResult<AgentArchiveResult>;

export async function runArchiveCommand(
  agentIdArg: string,
  options: AgentArchiveOptions,
  _command: Command,
): Promise<AgentArchiveCommandResult> {
  return runArchiveCommandWithDeps(agentIdArg, options, {
    connectToDaemon,
    isInteractive: () =>
      process.stdin.isTTY === true &&
      process.stderr.isTTY === true &&
      !process.env.PASEO_AGENT_ID?.trim(),
    confirm: async (message) => {
      const prompt = createInterface({ input: process.stdin, output: process.stderr });
      try {
        return /^(y|yes)$/i.test((await prompt.question(message)).trim());
      } finally {
        prompt.close();
      }
    },
  });
}

export async function runArchiveCommandWithDeps(
  agentIdArg: string,
  options: AgentArchiveOptions,
  deps: {
    connectToDaemon: typeof connectToDaemon;
    isInteractive: () => boolean;
    confirm: (message: string) => Promise<boolean>;
  },
): Promise<AgentArchiveCommandResult> {
  // Validate arguments
  const query = agentIdArg?.trim();
  if (!query) {
    const error: CommandError = {
      code: "MISSING_AGENT_ID",
      message: "Agent ID is required",
      details: "Usage: paseo agent archive <id-or-name>",
    };
    throw error;
  }

  const client = await deps.connectToDaemon({ target: options.daemonTarget });

  try {
    const agents = [];
    let cursor: string | undefined;
    do {
      const page = await client.fetchAgents({
        filter: { includeArchived: true },
        page: { limit: 200, ...(cursor ? { cursor } : {}) },
      });
      agents.push(...page.entries.map((entry) => entry.agent));
      cursor = page.pageInfo.nextCursor ?? undefined;
    } while (cursor);
    const prefix = query.toLowerCase();
    if (!agents.some((agent) => agent.id === query)) {
      const matches = agents.filter((agent) => agent.id.toLowerCase().startsWith(prefix));
      if (matches.length > 1) {
        throw {
          code: "AMBIGUOUS_AGENT_ID",
          message: "Multiple agents match this ID prefix",
          details: "Use the full ID of the agent to archive",
        } satisfies CommandError;
      }
    }
    const agentId = resolveAgentId(query, agents);
    if (!agentId) {
      const error: CommandError = {
        code: "AGENT_NOT_FOUND",
        message: `Agent not found: ${agentIdArg}`,
        details: 'Use "paseo ls" to list available agents',
      };
      throw error;
    }
    const agent = agents.find((entry) => entry.id === agentId);
    if (!agent) {
      throw new Error(`Resolved agent missing from fetched agents: ${agentId}`);
    }

    // Check if agent is already archived
    if (agent.archivedAt) {
      const error: CommandError = {
        code: "AGENT_ALREADY_ARCHIVED",
        message: `Agent ${agentId.slice(0, 7)} is already archived`,
        details: `Archived at: ${agent.archivedAt}`,
      };
      throw error;
    }

    // Check if agent is running and reject unless --force is set
    if (agent.status === "running" && !options.force) {
      const error: CommandError = {
        code: "AGENT_RUNNING",
        message: `Agent ${agentId.slice(0, 7)} is currently running`,
        details:
          "Use --force to archive a running agent (it will interrupt the active run), or stop it first with: paseo agent stop. Use paseo agent delete to hard-delete it.",
      };
      throw error;
    }

    if (!isDelegatedAgent(agent)) {
      if (options.yes) {
        if (query !== agentId) {
          throw {
            code: "FULL_AGENT_ID_REQUIRED",
            message: "Archiving an independent agent with --yes requires its full ID",
          } satisfies CommandError;
        }
      } else {
        const structured =
          options.json === true ||
          Boolean(options.outputSchema) ||
          ["json", "yaml"].includes(options.format?.trim().toLowerCase() ?? "");
        if (structured || !deps.isInteractive()) {
          throw {
            code: "ARCHIVE_CONFIRMATION_REQUIRED",
            message: "Archiving an independent agent requires confirmation",
            details: "Confirm in an interactive terminal or pass its full agent ID with --yes",
          } satisfies CommandError;
        }
        if (!(await deps.confirm(`Archive the independent agent ${agentId}? [y/N] `))) {
          throw {
            code: "ARCHIVE_CANCELLED",
            message: "Archive cancelled",
          } satisfies CommandError;
        }
      }
    }

    const result = await client.archiveAgent(agentId);

    return {
      type: "single",
      data: {
        agentId,
        status: "archived",
        archivedAt: result.archivedAt,
      },
      schema: archiveSchema,
    };
  } catch (err) {
    // Re-throw CommandError as-is
    if (err && typeof err === "object" && "code" in err) {
      throw err;
    }

    const message = err instanceof Error ? err.message : String(err);
    const error: CommandError = {
      code: "ARCHIVE_FAILED",
      message: `Failed to archive agent: ${message}`,
    };
    throw error;
  } finally {
    await client.close().catch(() => {});
  }
}
