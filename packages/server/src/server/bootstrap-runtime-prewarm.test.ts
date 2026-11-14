import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import pino from "pino";
import { afterEach, expect, test, vi } from "vitest";

import type { AgentRuntimePrewarmerOptions } from "./agent/agent-runtime-prewarm.js";
import { createPaseoDaemon, type PaseoDaemonConfig } from "./bootstrap.js";
import { createTestAgentClients } from "./test-utils/fake-agent-client.js";

const prewarmerOptions = vi.hoisted((): AgentRuntimePrewarmerOptions[] => []);

vi.mock("./agent/agent-runtime-prewarm.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./agent/agent-runtime-prewarm.js")>();
  class RecordingPrewarmer extends actual.AgentRuntimePrewarmer {
    constructor(options: AgentRuntimePrewarmerOptions) {
      super(options);
      prewarmerOptions.push(options);
    }
  }
  return { ...actual, AgentRuntimePrewarmer: RecordingPrewarmer };
});

let tempRoot: string | null = null;
let staticDir: string | null = null;

afterEach(async () => {
  await Promise.all([
    tempRoot ? rm(tempRoot, { recursive: true, force: true }) : Promise.resolve(),
    staticDir ? rm(staticDir, { recursive: true, force: true }) : Promise.resolve(),
  ]);
  tempRoot = null;
  staticDir = null;
});

test("the daemon gives its agent manager the configured wait of a prewarmed process", async () => {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), "paseo-prewarm-bootstrap-"));
  staticDir = await mkdtemp(path.join(os.tmpdir(), "paseo-static-"));
  const paseoHome = path.join(tempRoot, ".paseo");
  const daemon = await createPaseoDaemon(
    {
      listen: "127.0.0.1:0",
      paseoHome,
      corsAllowedOrigins: [],
      hostnames: true,
      mcpEnabled: false,
      staticDir,
      mcpDebug: false,
      agentClients: createTestAgentClients(),
      agentStoragePath: path.join(paseoHome, "agents"),
      relayEnabled: false,
      appBaseUrl: "https://app.paseo.sh",
      agentPrewarmRuntimeMs: 123_000,
    } as PaseoDaemonConfig,
    pino({ level: "silent" }),
  );

  try {
    // Without it the manager starts no process ahead of a send, whatever the config says.
    expect(prewarmerOptions.map((options) => options.unusedReleaseMs)).toEqual([123_000]);
  } finally {
    await daemon.stop().catch(() => undefined);
  }
});
