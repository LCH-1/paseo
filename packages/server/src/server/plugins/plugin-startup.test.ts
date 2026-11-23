import { EventEmitter, once } from "node:events";
import { mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import pino from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DaemonConfigStore } from "../daemon-config-store.js";
import { BuiltinPluginLoader } from "./builtin/index.js";
import { compilePlugin } from "./compiler.js";
import { PluginService } from "./index.js";
import { PluginRuntime } from "./runtime.js";
import type { PluginSessionSocket } from "./session-socket.js";

type TestPluginRuntime = NonNullable<
  NonNullable<ConstructorParameters<typeof PluginService>[3]>["runtime"]
>;
type PluginSources = Record<string, { source: "directory"; path: string; enabled?: boolean }>;

vi.mock(import("./compiler.js"), async (importOriginal) => {
  const compiler = await importOriginal();
  return { ...compiler, compilePlugin: vi.fn(compiler.compilePlugin) };
});

const roots: string[] = [];
afterEach(async () => {
  vi.clearAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), prefix));
  roots.push(directory);
  return directory;
}

function createStore(home: string, plugins: PluginSources): DaemonConfigStore {
  return new DaemonConfigStore(home, {
    mcp: { injectIntoAgents: true },
    browserTools: { enabled: false },
    providers: {},
    metadataGeneration: { providers: [] },
    autoArchiveAfterMerge: false,
    enableTerminalAgentHooks: false,
    appendSystemPrompt: "",
    pluginsEnabled: true,
    plugins,
  });
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const providerIds = (service: PluginService) =>
  service
    .getProviderRegistrations()
    .map(({ id }) => id)
    .join(",");

const markerSource = (marker: string) =>
  `export default function contribute() { return () => ${JSON.stringify(marker)}; }`;

type MarkedChild = EventEmitter & {
  connected: boolean;
  killed: boolean;
  stdout: PassThrough;
  stderr: PassThrough;
  send(
    message: { type: string; bundle?: string },
    callback?: (error: Error | null) => void,
  ): boolean;
  kill(): boolean;
  disconnect(): void;
};

/** A plugin service on the real runtime and compiler whose children only record their bundle. */
async function createMarkedService(manifest: object, logger = pino({ level: "silent" })) {
  const home = await temporaryDirectory("paseo-plugin-startup-");
  const directory = await temporaryDirectory("paseo-plugin-startup-plugin-");
  await writeFile(path.join(directory, "paseo-plugin.json"), JSON.stringify(manifest));
  await writeFile(path.join(directory, "index.server.ts"), markerSource("first marker"));
  // The disk cache declines builds whose inputs may have changed during the build.
  const stable = new Date(0);
  await utimes(path.join(directory, "index.server.ts"), stable, stable);
  await utimes(path.join(directory, "paseo-plugin.json"), stable, stable);
  await utimes(directory, stable, stable);
  const bundles: string[] = [];
  const close = (child: MarkedChild) => {
    child.connected = false;
    queueMicrotask(() => child.emit("close", 0, null));
  };
  const spawnChild = () => {
    const child = Object.assign(new EventEmitter(), {
      connected: true,
      killed: false,
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    }) as MarkedChild;
    child.send = (message, callback) => {
      callback?.(null);
      if (message.type === "initialize") {
        bundles.push(message.bundle ?? "");
        queueMicrotask(() => child.emit("message", { type: "ready", methods: [], providers: [] }));
      }
      if (message.type === "shutdown") close(child);
      return true;
    };
    child.kill = () => {
      child.killed = true;
      close(child);
      return true;
    };
    child.disconnect = () => {
      child.connected = false;
    };
    return child;
  };
  const runtime = new PluginRuntime(logger, "0.4.0", {
    spawnChild,
    buildCacheDirectory: path.join(home, "plugin-builds"),
    sessionHost: {
      async attachPluginSocket(_pluginId: string, socket: PluginSessionSocket) {
        return { closed: new Promise<void>((resolve) => socket.once("close", () => resolve())) };
      },
    },
  });
  const service = new PluginService(
    pino({ level: "silent" }),
    createStore(home, { marked: { source: "directory", path: directory } }),
    "0.4.0",
    { runtime },
  );
  return { service, directory, bundles, buildCacheDirectory: path.join(home, "plugin-builds") };
}

interface ChildScript {
  /** How long the child takes to report ready. */
  readyAfterMs: number;
  /** The child exits on its own this long after reporting ready. */
  exitAfterReadyMs?: number;
  events?: string[];
}

type ScriptedChild = EventEmitter & {
  connected: boolean;
  killed: boolean;
  stdout: PassThrough;
  stderr: PassThrough;
  send(
    message: { type: string; pluginId?: string; requestId?: string },
    callback?: (error: Error | null) => void,
  ): boolean;
  kill(): boolean;
  disconnect(): void;
};

/**
 * A plugin service on the real runtime and compiler whose children follow `scripts`.
 * Like a real child process, a child that has exited ignores kill() and never closes again.
 */
async function createScriptedService(scripts: Record<string, ChildScript>) {
  const home = await temporaryDirectory("paseo-plugin-startup-");
  const sources: PluginSources = {};
  for (const id of Object.keys(scripts)) {
    const directory = await temporaryDirectory(`paseo-plugin-startup-${id}-`);
    await writeFile(path.join(directory, "paseo-plugin.json"), JSON.stringify({ id }));
    await writeFile(path.join(directory, "index.server.ts"), markerSource(id));
    sources[id] = { source: "directory", path: directory };
  }
  const hookCalls: string[] = [];
  const closes = new EventEmitter();
  const spawnChild = () => {
    let exited = false;
    let pluginId = "";
    const child = Object.assign(new EventEmitter(), {
      connected: true,
      killed: false,
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    }) as ScriptedChild;
    const exit = () => {
      if (exited) return;
      exited = true;
      child.connected = false;
      child.emit("close", 0, null);
      closes.emit(`close:${pluginId}`);
    };
    child.send = (message, callback) => {
      if (exited) {
        callback?.(new Error("Channel closed"));
        return false;
      }
      callback?.(null);
      if (message.type === "initialize") {
        pluginId = message.pluginId ?? "";
        const script = scripts[pluginId]!;
        setTimeout(() => {
          child.emit("message", {
            type: "ready",
            methods: [],
            providers: [],
            hooks: script.events ?? [],
          });
          if (script.exitAfterReadyMs !== undefined) setTimeout(exit, script.exitAfterReadyMs);
        }, script.readyAfterMs);
      } else if (message.type === "hook") {
        hookCalls.push(pluginId);
        queueMicrotask(() =>
          child.emit("message", { type: "result", requestId: message.requestId, output: null }),
        );
      } else if (message.type === "shutdown") {
        queueMicrotask(exit);
      }
      return true;
    };
    child.kill = () => {
      if (exited) return false;
      child.killed = true;
      queueMicrotask(exit);
      return true;
    };
    child.disconnect = () => {
      child.connected = false;
    };
    return child;
  };
  const runtime = new PluginRuntime(pino({ level: "silent" }), "0.4.0", {
    spawnChild,
    sessionHost: {
      async attachPluginSocket(_pluginId: string, socket: PluginSessionSocket) {
        return { closed: new Promise<void>((resolve) => socket.once("close", () => resolve())) };
      },
    },
  });
  const service = new PluginService(
    pino({ level: "silent" }),
    createStore(home, sources),
    "0.4.0",
    { runtime },
  );
  /** Settles once a child of `pluginId` has closed and the runtime has heard it. */
  const childClosed = (pluginId: string) => once(closes, `close:${pluginId}`).then(() => undefined);
  return { service, runtime, sources, hookCalls, childClosed };
}

/** Settles with the promise's outcome, or "hung" when it is still pending after `ms`. */
async function within<Value>(promise: Promise<Value>, ms = 3_000): Promise<Value | "hung"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const hung = new Promise<"hung">((resolve) => {
    timer = setTimeout(() => resolve("hung"), ms);
  });
  try {
    return await Promise.race([promise, hung]);
  } finally {
    clearTimeout(timer);
  }
}

describe("plugin startup", () => {
  it("publishes into the runtime in list order, which is the order lifecycle events reach plugins", async () => {
    const { service, runtime, hookCalls } = await createScriptedService({
      slow: { readyAfterMs: 300, events: ["agent.turn.before"] },
      fast: { readyAfterMs: 0, events: ["agent.turn.before"] },
    });
    await service.start();

    runtime.emit("agent.turn.before", { agent: {}, turnId: null } as never);
    await runtime.drainEvents();

    expect(hookCalls).toEqual(["slow", "fast"]);
    await service.stopAllPlugins();
  });

  it("fails a plugin whose process exits while it waits to publish, and still stops", async () => {
    const { service, runtime } = await createScriptedService({
      slow: { readyAfterMs: 500 },
      crashy: { readyAfterMs: 0, exitAfterReadyMs: 50 },
    });

    await service.start();

    expect(await service.listPlugins()).toMatchObject([
      {
        id: "crashy",
        status: "failed",
        error: expect.stringContaining("Plugin crashy exited during initialization"),
      },
      { id: "slow", status: "running" },
    ]);
    expect(runtime.catalog().map(({ id }) => id)).toEqual(["slow"]);
    expect(await within(service.stopAllPlugins())).toBeUndefined();
  });

  it("cancels a start whose process already exited without waiting for a second close", async () => {
    const { runtime, sources, childClosed } = await createScriptedService({
      crashy: { readyAfterMs: 0, exitAfterReadyMs: 0 },
    });
    // Its turn comes only after the close, however long compiling takes.
    const exited = childClosed("crashy");

    const start = runtime
      .startPlugin(
        "crashy",
        sources.crashy!.path,
        () => false,
        () => exited,
      )
      .catch((error: Error) => error.message);

    expect(await within(start)).toBe("Plugin start cancelled: crashy");
    expect(runtime.catalog()).toEqual([]);
  });

  it("loads plugins side by side but publishes them in list order, built-ins first", async () => {
    const home = await temporaryDirectory("paseo-plugin-startup-");
    const builtinIds = ["b0", "b1", "b2", "b3", "b4", "b5"];
    const configuredIds = ["c0", "c1", "c2"];
    // Later plugins finish loading first.
    const delay = (id: string) => 10 * (5 - Number(id.slice(1)));
    const events: string[] = [];
    const discovered: string[] = [];
    const running = new Set<string>();
    let loading = 0;
    let peak = 0;
    const load = async (id: string, waitTurn?: () => Promise<void>) => {
      events.push(`load:${id}`);
      loading += 1;
      peak = Math.max(peak, loading);
      await pause(delay(id));
      loading -= 1;
      if (id === "c1") throw new Error("c1 failed to load");
      await waitTurn?.();
      running.add(id);
      events.push(`publish:${id}`);
    };
    const runtime: TestPluginRuntime = {
      getUsageSourceRegistrations: (id) => [{ id: `${id}-usage`, label: id }],
      fetchUsage: async () => undefined,
      discoverUsage: async (_pluginId, sourceId) => {
        discovered.push(sourceId);
        return [];
      },
      catalog: () => [...running].map((id) => ({ id, clientBundle: "" })),
      invoke: async () => undefined,
      getLogs: () => [],
      clearLogs: () => undefined,
      getProviderRegistrations: (id) =>
        id === "b1" || id === "b4" ? [{ id: `${id}-provider`, label: id }] : [],
      startBuiltinPlugin: (plugin, waitTurn) => load(plugin.id, waitTurn),
      startPlugin: (id, _path, canPublish, waitTurn) =>
        load(id, async () => {
          await waitTurn?.();
          if (!canPublish()) throw new Error(`Plugin start cancelled: ${id}`);
        }),
      stopPluginById: async (id) => running.delete(id),
      stopAll: async () => running.clear(),
      subscribe: () => () => undefined,
      bindPaseoSessionHost: () => undefined,
      connectProvider: async () => {
        throw new Error("No provider connections in this test");
      },
    };
    const service = new PluginService(
      pino({ level: "silent" }),
      createStore(
        home,
        Object.fromEntries(
          configuredIds.map((id) => [id, { source: "directory", path: path.join(home, id) }]),
        ),
      ),
      "0.4.0",
      { runtime, builtinPlugins: new BuiltinPluginLoader(path.join(home, "builtins"), builtinIds) },
    );
    const notified: string[] = [];
    service.subscribe((id) => notified.push(id));
    service.subscribeProviderRegistrations(() => events.push(`providers:${providerIds(service)}`));

    await service.start();

    expect(events.filter((event) => !event.startsWith("load:"))).toEqual([
      "publish:b0",
      "publish:b1",
      "providers:b1-provider",
      "publish:b2",
      "publish:b3",
      "publish:b4",
      "providers:b1-provider,b4-provider",
      "publish:b5",
      "publish:c0",
      "publish:c2",
    ]);
    expect(events.indexOf("load:c0")).toBeGreaterThan(events.indexOf("publish:b5"));
    expect(events.indexOf("load:b1")).toBeLessThan(events.indexOf("publish:b0"));
    expect(peak).toBe(4);
    expect(notified).toEqual(["c0", "c1", "c2"]);
    expect(await service.listPlugins()).toMatchObject([
      { id: "c0", status: "running" },
      { id: "c1", status: "failed", error: "c1 failed to load" },
      { id: "c2", status: "running" },
    ]);
    await service.listUsageReports();
    expect(discovered).toEqual(
      ["b0", "b1", "b2", "b3", "b4", "b5", "c0", "c2"].map((id) => `${id}-usage`),
    );
  });

  it("compiles a configured plugin once at startup and afresh when reloaded", async () => {
    const { service, directory, bundles, buildCacheDirectory } = await createMarkedService({ id: "marked" });

    await service.start();

    expect(compilePlugin).toHaveBeenCalledTimes(1);
    expect(bundles).toEqual([expect.stringContaining("first marker")]);
    expect((await readdir(buildCacheDirectory)).filter((entry) => entry.endsWith(".build"))).toHaveLength(1);

    await writeFile(path.join(directory, "index.server.ts"), markerSource("second marker"));
    await service.reloadPlugin("marked");

    expect(compilePlugin).toHaveBeenCalledTimes(2);
    expect(bundles).toHaveLength(2);
    expect(bundles[1]).toContain("second marker");
    await service.stopAllPlugins();
  });

  it("reports the compiler's boundary-check fallback once across reloads", async () => {
    const actual = (await vi.importActual<typeof import("./compiler.js")>("./compiler.js")).compilePlugin;
    const reportFallback: typeof actual = (entries, cache, onLog) => {
      onLog?.({ reason: "worker unavailable", boundaryFallback: true }, "Plugin boundary checks run on the compiler thread");
      return actual(entries, cache, onLog);
    };
    vi.mocked(compilePlugin).mockImplementationOnce(reportFallback).mockImplementationOnce(reportFallback);
    const lines: string[] = [];
    const logger = pino({ level: "warn" }, { write: (line: string) => lines.push(line) });
    const { service, directory, bundles } = await createMarkedService({ id: "marked" }, logger);

    await service.start();
    await writeFile(path.join(directory, "index.server.ts"), markerSource("second marker"));
    await service.reloadPlugin("marked");

    expect(bundles).toEqual([
      expect.stringContaining("first marker"),
      expect.stringContaining("second marker"),
    ]);
    const warnings = lines
      .map((line) => JSON.parse(line) as { msg: string; reason?: string })
      .filter(({ msg }) => msg.includes("boundary checks"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.reason).toBe("worker unavailable");
    await service.stopAllPlugins();
  });

  it("does not reuse a startup compile for a plugin that failed before compiling", async () => {
    const { service, directory, bundles } = await createMarkedService({
      id: "marked",
      requirements: { paseo: ">=99.0.0" },
    });
    await service.start();
    expect(await service.listPlugins()).toMatchObject([{ id: "marked", status: "failed" }]);
    expect(compilePlugin).not.toHaveBeenCalled();

    await writeFile(path.join(directory, "paseo-plugin.json"), JSON.stringify({ id: "marked" }));
    await writeFile(path.join(directory, "index.server.ts"), markerSource("second marker"));
    await service.reloadPlugin("marked");

    expect(compilePlugin).toHaveBeenCalledTimes(1);
    expect(bundles).toEqual([expect.stringContaining("second marker")]);
    await service.stopAllPlugins();
  });
});
