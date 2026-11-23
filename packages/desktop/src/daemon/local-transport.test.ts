import { describe, expect, it, vi } from "vitest";
import {
  buildSshArgs,
  createLocalTransportManager,
  LOCAL_TRANSPORT_SETUP_TIMEOUT_MS,
  parseTransportTarget,
  resolveSshFailureDetail,
  type TransportEndpoint,
  type TransportEventPayload,
  type TransportWebSocket,
} from "./local-transport";

const SESSION_INPUT = {
  sessionId: "local-session-test",
  target: { transportType: "ssh", host: "build-box" },
} as const;

function createConnectingSocket(): TransportWebSocket & {
  close: ReturnType<typeof vi.fn>;
  terminate: ReturnType<typeof vi.fn>;
} {
  return {
    readyState: 0,
    once: vi.fn(),
    on: vi.fn(),
    send: vi.fn(),
    close: vi.fn(),
    terminate: vi.fn(),
  } as unknown as TransportWebSocket & {
    close: ReturnType<typeof vi.fn>;
    terminate: ReturnType<typeof vi.fn>;
  };
}

function createEndpoint(): TransportEndpoint & { close: ReturnType<typeof vi.fn> } {
  return {
    url: "ws://127.0.0.1:12345/ws",
    close: vi.fn(),
    failureDetail: () => null,
  };
}

interface ScheduledTimeout {
  callback: () => void;
  delayMs: number;
  cancelled: boolean;
}

function createManagerHarness(
  resolveEndpoint: () => Promise<TransportEndpoint>,
  sockets: TransportWebSocket[],
) {
  const events: TransportEventPayload[] = [];
  const eventOwners: Array<WebContents | undefined> = [];
  const scheduledTimeouts: ScheduledTimeout[] = [];
  const createWebSocket = vi.fn(() => {
    const socket = sockets.shift();
    if (!socket) {
      throw new Error("No fake WebSocket is available");
    }
    return socket;
  });
  const manager = createLocalTransportManager({
    resolveEndpoint,
    createWebSocket,
    scheduleTimeout(callback, delayMs) {
      const scheduled = { callback, delayMs, cancelled: false };
      scheduledTimeouts.push(scheduled);
      return () => {
        scheduled.cancelled = true;
      };
    },
    emitEvent: (event, owner) => {
      events.push(event);
      eventOwners.push(owner);
    },
  });
  return { createWebSocket, events, eventOwners, manager, scheduledTimeouts };
}

function createOpenSocket() {
  return Object.assign(new EventEmitter(), {
    readyState: 1,
    close: vi.fn(),
    terminate: vi.fn(),
    send: vi.fn((_payload: unknown, callback: () => void) => callback()),
  });
}

function createOwner() {
  const owner = Object.assign(new EventEmitter(), { isDestroyed: () => false });
  return owner as unknown as EventEmitter & WebContents;
}

describe("Remote SSH desktop transport", () => {
  it("builds a batch-mode SSH stdio tunnel with optional connection settings", () => {
    expect(
      buildSshArgs({
        transportType: "ssh",
        host: "deploy@example.com",
        sshPort: 2222,
        daemonPort: 7777,
      }),
    ).toEqual([
      "-T",
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=10",
      "-o",
      "ServerAliveInterval=15",
      "-o",
      "ServerAliveCountMax=3",
      "-o",
      "ClearAllForwardings=yes",
      "-o",
      "ExitOnForwardFailure=yes",
      "-p",
      "2222",
      "-W",
      "127.0.0.1:7777",
      "deploy@example.com",
    ]);
  });

  it("rejects unsafe SSH targets at the IPC boundary", () => {
    expect(() =>
      parseTransportTarget({ transportType: "ssh", host: "-oProxyCommand=bad" }),
    ).toThrow("SSH host is invalid");
    expect(() =>
      parseTransportTarget({ transportType: "ssh", host: "build-box", sshPort: 0 }),
    ).toThrow("SSH port must be between 1 and 65535");
    expect(() =>
      parseTransportTarget({ transportType: "ssh", host: "build-box", daemonPort: 65536 }),
    ).toThrow("Daemon port must be between 1 and 65535");
  });

  it("surfaces SSH stderr before the child exit event settles", () => {
    expect(resolveSshFailureDetail(null, "Permission denied.\n")).toBe("Permission denied.");
    expect(resolveSshFailureDetail("ssh exited with code 255", "earlier stderr")).toBe(
      "ssh exited with code 255",
    );
  });
});

describe("local transport session lifecycle", () => {
  it("delivers traffic only to the connection owner and cleans up on full navigation", async () => {
    const owner = createOwner();
    const otherOwner = createOwner();
    const socket = createOpenSocket();
    const endpoint = createEndpoint();
    const { events, eventOwners, manager } = createManagerHarness(async () => endpoint, [socket]);
    const { sessionId } = SESSION_INPUT;
    manager.open({ ...SESSION_INPUT, binaryMode: "bytes" }, owner);
    await Promise.resolve();
    socket.emit("open");
    socket.emit("message", Buffer.from('{"type":"pong"}'), false);
    const binary = Buffer.of(0, 255, 128);
    socket.emit("message", [binary.subarray(0, 1), binary.subarray(1)], true);
    expect(events).toEqual([
      { sessionId, kind: "open", binaryMode: "bytes" },
      { sessionId, kind: "message", text: '{"type":"pong"}' },
      { sessionId, kind: "message", binary },
    ]);
    expect(eventOwners).toEqual([owner, owner, owner]);

    await expect(manager.send({ sessionId, text: "foreign" }, otherOwner)).rejects.toThrow(
      "not found",
    );
    manager.close(sessionId, otherOwner);
    owner.emit("did-start-navigation", {}, "paseo://app/#section", true, true);
    owner.emit("did-start-navigation", {}, "paseo://app/frame", false, false);
    expect(endpoint.close).not.toHaveBeenCalled();
    await manager.send({ sessionId, binary: Uint8Array.of(0, 255, 128, 42).subarray(0, 3) }, owner);
    expect(socket.send.mock.calls[0]?.[0]).toEqual(binary);
    owner.emit("did-start-navigation", {}, "paseo://app/reloaded", false, true);
    expect(endpoint.close).toHaveBeenCalledOnce();
  });

  it("closes all sessions owned by a renderer that exits and preserves legacy binary frames", async () => {
    const owner = createOwner();
    const first = createOpenSocket();
    const second = createOpenSocket();
    const endpoints = [createEndpoint(), createEndpoint()];
    let index = 0;
    const { events, manager } = createManagerHarness(
      async () => endpoints[index++]!,
      [first, second],
    );
    manager.open(SESSION_INPUT, owner);
    manager.open({ ...SESSION_INPUT, sessionId: "another-session" }, owner);
    await Promise.resolve();
    first.emit("open");
    first.emit("message", Buffer.of(0, 255, 128), true);
    expect(events[1]).toEqual({
      sessionId: SESSION_INPUT.sessionId,
      kind: "message",
      binaryBase64: "AP+A",
    });
    expect(owner.listenerCount("render-process-gone")).toBe(1);
    owner.emit("render-process-gone");
    for (const endpoint of endpoints) expect(endpoint.close).toHaveBeenCalledOnce();
  });
  it("releases an opening transport when its setup deadline expires", async () => {
    const firstEndpoint = createEndpoint();
    const secondEndpoint = createEndpoint();
    const firstSocket = createConnectingSocket();
    const secondSocket = createConnectingSocket();
    const endpoints = [firstEndpoint, secondEndpoint];
    const { events, manager, scheduledTimeouts } = createManagerHarness(
      async () => endpoints.shift() ?? createEndpoint(),
      [firstSocket, secondSocket],
    );

    manager.open(SESSION_INPUT);
    await Promise.resolve();

    expect(scheduledTimeouts[0]?.delayMs).toBe(LOCAL_TRANSPORT_SETUP_TIMEOUT_MS);
    scheduledTimeouts[0]?.callback();

    expect(firstSocket.terminate).toHaveBeenCalledTimes(1);
    expect(firstEndpoint.close).toHaveBeenCalledTimes(1);
    expect(events).toEqual([
      {
        sessionId: SESSION_INPUT.sessionId,
        kind: "error",
        error: "Connection to Remote SSH host build-box timed out during setup.",
      },
    ]);

    manager.close(SESSION_INPUT.sessionId);
    expect(firstSocket.terminate).toHaveBeenCalledTimes(1);
    expect(firstEndpoint.close).toHaveBeenCalledTimes(1);

    expect(() => manager.open(SESSION_INPUT)).not.toThrow();
    await Promise.resolve();
    manager.close(SESSION_INPUT.sessionId);
    expect(secondSocket.terminate).toHaveBeenCalledTimes(1);
    expect(secondEndpoint.close).toHaveBeenCalledTimes(1);
  });

  it("releases a connecting transport when the caller closes it", async () => {
    const endpoint = createEndpoint();
    const socket = createConnectingSocket();
    const { events, manager, scheduledTimeouts } = createManagerHarness(
      async () => endpoint,
      [socket],
    );

    manager.open(SESSION_INPUT);
    await Promise.resolve();
    manager.close(SESSION_INPUT.sessionId);
    manager.close(SESSION_INPUT.sessionId);

    expect(socket.terminate).toHaveBeenCalledTimes(1);
    expect(endpoint.close).toHaveBeenCalledTimes(1);
    expect(scheduledTimeouts[0]?.cancelled).toBe(true);
    expect(events).toEqual([]);
  });

  it("closes an endpoint that resolves after the caller cancels setup", async () => {
    const endpoint = createEndpoint();
    let resolveEndpoint: ((endpoint: TransportEndpoint) => void) | null = null;
    const endpointPromise = new Promise<TransportEndpoint>((resolve) => {
      resolveEndpoint = resolve;
    });
    const socket = createConnectingSocket();
    const { createWebSocket, events, manager } = createManagerHarness(
      () => endpointPromise,
      [socket],
    );

    manager.open(SESSION_INPUT);
    manager.close(SESSION_INPUT.sessionId);
    resolveEndpoint?.(endpoint);
    await Promise.resolve();
    await Promise.resolve();

    expect(endpoint.close).toHaveBeenCalledTimes(1);
    expect(createWebSocket).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });
});
import { EventEmitter } from "node:events";
import type { WebContents } from "electron";
