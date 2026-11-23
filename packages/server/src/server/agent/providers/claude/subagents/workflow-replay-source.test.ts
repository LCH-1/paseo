import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  materializeProviderImage,
  renderProviderImageOutputAsAssistantMarkdown,
} from "../../provider-image-output.js";
import { describe, expect, it } from "vitest";

import { ProviderSubagentStore } from "../../../provider-subagents/store.js";
import { foldSubagentObservations, type SubagentObservation } from "./observation.js";
import {
  observeReplayWorkflows,
  observeReplayWorkflowsSteps,
  parseClaudeWorkflowRun,
  type ClaudeWorkflowParentEntry,
} from "./workflow-replay-source.js";

const TOOL_CALL_ID = "toolu_01XskpjeASyuFyXC5qsLHYps";
const RUN_ID = "wf_4a0af4f7-f56";

function parentEntries(
  resultContent: unknown = `Workflow launched in background.\nRun ID: ${RUN_ID}`,
): ClaudeWorkflowParentEntry[] {
  return [
    {
      message: {
        content: [{ type: "tool_use", id: TOOL_CALL_ID, name: "Workflow", input: {} }],
      },
    },
    {
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: TOOL_CALL_ID,
            content: resultContent,
          },
        ],
      },
    },
  ];
}

describe("Claude workflow replay", () => {
  it("skips parent history when there are no workflow summaries", async () => {
    const entries = {
      [Symbol.iterator](): Iterator<ClaudeWorkflowParentEntry> {
        throw new Error("parent history must not be read");
      },
    };
    await expect(
      observeReplayWorkflows({ workflows: [], parentEntries: entries }),
    ).resolves.toEqual([]);
  });

  it("links workflow results from a single traversal, including results before their calls", async () => {
    const [call, result] = parentEntries();
    const entries = (async function* () {
      yield result!;
      yield call!;
    })();
    const observations = await observeReplayWorkflows({
      workflows: [{ runId: RUN_ID, status: "completed" }],
      parentEntries: entries,
    });
    expect(observations).toEqual([
      { kind: "declared", id: TOOL_CALL_ID, toolCallId: TOOL_CALL_ID, title: "Workflow" },
      { kind: "subtitle", id: TOOL_CALL_ID, subtitle: "Workflow" },
      { kind: "status", id: TOOL_CALL_ID, status: "completed" },
    ]);
  });

  it("parses the persisted run summary observed from Claude Code 2.1.220", async () => {
    expect(
      parseClaudeWorkflowRun(
        JSON.stringify({
          runId: RUN_ID,
          timestamp: "2026-08-06T08:04:46.347Z",
          summary: "Runs one deterministic child and returns its structured result",
          workflowName: "paseo-workflow-one-child",
          status: "completed",
          startTime: 1786003484150,
          defaultModel: "claude-sonnet-5",
          totalTokens: 20_417,
          workflowProgress: [{ type: "workflow_phase", title: "Inspect" }],
        }),
      ),
    ).toEqual({
      runId: RUN_ID,
      timestamp: "2026-08-06T08:04:46.347Z",
      summary: "Runs one deterministic child and returns its structured result",
      workflowName: "paseo-workflow-one-child",
      status: "completed",
      startTime: 1786003484150,
      defaultModel: "claude-sonnet-5",
      totalTokens: 20_417,
    });
  });

  it("rebuilds the same generic completed descriptor through the parent Workflow call", async () => {
    const observations = await observeReplayWorkflows({
      workflows: [
        {
          runId: RUN_ID,
          summary: "Runs one deterministic child and returns its structured result",
          status: "completed",
          startTime: 1786003484150,
          defaultModel: "claude-sonnet-5",
          totalTokens: 20_417,
        },
      ],
      parentEntries: parentEntries(),
    });
    const store = new ProviderSubagentStore();
    for (const event of foldSubagentObservations(observations)) {
      store.apply("parent", "claude", event);
    }

    expect(store.get("parent", TOOL_CALL_ID)).toMatchObject({
      id: TOOL_CALL_ID,
      title: "Workflow",
      description: "Runs one deterministic child and returns its structured result",
      subtitle: "Workflow · Sonnet 5 · 20.4k tokens",
      status: "completed",
      toolCallId: TOOL_CALL_ID,
    });
  });

  it("rebuilds a workflow when Claude persists its result as structured text blocks", async () => {
    const observations = await observeReplayWorkflows({
      workflows: [{ runId: RUN_ID, summary: "Structured result workflow", status: "completed" }],
      parentEntries: parentEntries([
        {
          type: "text",
          text: `Workflow launched in background.\nRun ID: ${RUN_ID}`,
        },
      ]),
    });
    const store = new ProviderSubagentStore();
    for (const event of foldSubagentObservations(observations)) {
      store.apply("parent", "claude", event);
    }

    expect(store.get("parent", TOOL_CALL_ID)).toMatchObject({
      id: TOOL_CALL_ID,
      title: "Workflow",
      description: "Structured result workflow",
      status: "completed",
    });
  });

  it("replays the workflow result without exposing its script or child prompt", async () => {
    const workflow = parseClaudeWorkflowRun(
      JSON.stringify({
        runId: RUN_ID,
        summary: "Inspect Paseo",
        status: "completed",
        result: { report: "What Paseo is\nA local-first coding-agent environment." },
        script: "SECRET WORKFLOW SOURCE",
        workflowProgress: [{ promptPreview: "SECRET CHILD PROMPT" }],
      }),
    );
    expect(workflow).not.toBeNull();
    if (!workflow) throw new Error("expected workflow");

    const observations = await observeReplayWorkflows({
      workflows: [workflow],
      parentEntries: parentEntries(),
    });

    expect(observations).toContainEqual({
      kind: "timeline",
      id: TOOL_CALL_ID,
      item: {
        type: "assistant_message",
        text: "What Paseo is\nA local-first coding-agent environment.",
      },
    });
    expect(JSON.stringify(observations)).not.toContain("SECRET WORKFLOW SOURCE");
    expect(JSON.stringify(observations)).not.toContain("SECRET CHILD PROMPT");
  });

  it("does not duplicate a result already present in the child transcript", async () => {
    const report = "What Paseo is\nA local-first coding-agent environment.";
    const observations = await observeReplayWorkflows({
      workflows: [
        { runId: RUN_ID, summary: "Inspect Paseo", status: "completed", result: { report } },
      ],
      parentEntries: parentEntries(),
      entriesByRunId: new Map([[RUN_ID, [{} as never]]]),
      convertEntry: () => [{ type: "assistant_message", text: report }],
    });

    expect(
      observations.filter(
        (observation) =>
          observation.kind === "timeline" &&
          observation.item.type === "assistant_message" &&
          observation.item.text === report,
      ),
    ).toHaveLength(1);
  });

  it("fails a nonterminal persisted run because its former runtime cannot update it", async () => {
    const observations = await observeReplayWorkflows({
      workflows: [{ runId: RUN_ID, summary: "Interrupted workflow", status: "running" }],
      parentEntries: parentEntries(),
    });

    expect(observations.at(-1)).toMatchObject({
      kind: "status",
      id: TOOL_CALL_ID,
      status: "failed",
    });
  });

  it("replays rows in time order, untimed rows last and rows of the same time as written", async () => {
    const at = (second: number): string => `2026-08-06T08:00:0${second}.000Z`;
    // Child transcripts one after another, each in time order, as Claude writes them.
    const rows = [
      { name: "a1", timestamp: at(1) },
      { name: "a-untimed" },
      { name: "a3", timestamp: at(3) },
      { name: "a5", timestamp: at(5) },
      { name: "b2", timestamp: Date.parse(at(2)) },
      { name: "b3", timestamp: at(3) },
      { name: "b-unreadable", timestamp: "not a time" },
      { name: "b4", timestamp: at(4) },
      { name: "c0", timestamp: at(0) },
      { name: "c6", timestamp: at(6) },
    ];

    const observations = await observeReplayWorkflows({
      workflows: [{ runId: RUN_ID, status: "completed" }],
      parentEntries: parentEntries(),
      entriesByRunId: new Map([[RUN_ID, rows]]),
      convertEntry: (entry) => [{ type: "assistant_message", text: String(entry.name) }],
    });

    expect(
      observations.flatMap((observation) =>
        observation.kind === "timeline" && observation.item.type === "assistant_message"
          ? [observation.item.text]
          : [],
      ),
    ).toEqual(["c0", "a1", "b2", "a3", "b3", "b4", "a5", "c6", "a-untimed", "b-unreadable"]);
  });

  it("replays a workflow of hundreds of thousands of rows in short steps", async () => {
    // Out of time order throughout: the most ordering work rows can take.
    const startOfDay = Date.parse("2026-08-06T00:00:00.000Z");
    let seed = 1;
    const rows = Array.from({ length: 200_000 }, (_, index) => {
      seed = (seed * 48_271) % 2_147_483_647;
      return { index, timestamp: new Date(startOfDay + (seed % 86_400_000)).toISOString() };
    });
    const steps = observeReplayWorkflowsSteps({
      workflows: [{ runId: RUN_ID, status: "completed" }],
      parentEntries: parentEntries(),
      entriesByRunId: new Map([[RUN_ID, rows]]),
      convertEntry: (entry) => [{ type: "assistant_message", text: String(entry.index) }],
    });

    let observations: SubagentObservation[] | null = null;
    let longestStepMs = 0;
    const startedAt = performance.now();
    while (!observations) {
      const stepStartedAt = performance.now();
      const step = await steps.next();
      longestStepMs = Math.max(longestStepMs, performance.now() - stepStartedAt);
      if (step.done) observations = step.value;
    }
    const totalMs = performance.now() - startedAt;

    expect(observations.filter((observation) => observation.kind === "timeline")).toHaveLength(
      rows.length,
    );
    // Sorting the rows in one step took most of this replay, and converting them in one step
    // half of it. Each step now does a small piece of either.
    expect(longestStepMs).toBeLessThan(totalMs / 8);
  });

  it("drops a run that no parent Workflow tool call declared", async () => {
    expect(
      await observeReplayWorkflows({
        workflows: [{ runId: RUN_ID, status: "completed" }],
        parentEntries: [],
      }),
    ).toEqual([]);
  });

  it.each(["", "not json", "[]", '{"status":"completed"}'])(
    "ignores malformed persisted content %j",
    (contents) => {
      expect(parseClaudeWorkflowRun(contents)).toBeNull();
    },
  );
});

it("awaits image materialization before publishing replay observations", async () => {
  const bytes = Buffer.from("async replay image fixture");
  const convertEntry = async () => {
    const item = await renderProviderImageOutputAsAssistantMarkdown(
      { data: bytes.toString("base64"), mimeType: "image/png" },
      { materialize: materializeProviderImage },
    );
    return item ? [item] : [];
  };
  const observations = await observeReplayWorkflows({
    workflows: [{ runId: RUN_ID, status: "completed" }],
    parentEntries: parentEntries(),
    entriesByRunId: new Map([[RUN_ID, [{ type: "assistant", message: { content: [] } }]]]),
    convertEntry,
  });
  const image = observations.find(
    (observation) =>
      observation.kind === "timeline" && observation.item.type === "assistant_message",
  );
  if (!image || image.kind !== "timeline" || image.item.type !== "assistant_message")
    throw new Error("Expected replay image");
  const source = image.item.text.match(/!\[Image\]\(([^)]+)\)/)?.[1];
  expect(source).toBeTruthy();
  expect(await readFile(fileURLToPath(source!))).toEqual(bytes);
});
