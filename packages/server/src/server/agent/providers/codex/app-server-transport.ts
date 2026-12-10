import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { Logger } from "pino";
import { z } from "zod";

import { terminateWithTreeKill } from "../../../../utils/tree-kill.js";

import { ProviderLineReader, ProviderStreamLimitError } from "../jsonl-frame-decoder.js";

// A measured long-thread resume was 19.75 MB; preserve the existing 32 MiB fixture
// with 4x margin for longer threads. This is provider stdout, not the client protocol.
export const CODEX_PROVIDER_LINE_BYTES = 128 * 1024 * 1024;

const DEFAULT_TIMEOUT_MS = 14 * 24 * 60 * 60 * 1000;
const APP_SERVER_GRACEFUL_SHUTDOWN_TIMEOUT_MS = 2_000;
const APP_SERVER_FORCE_SHUTDOWN_TIMEOUT_MS = 1_000;
const APP_SERVER_STDOUT_DRAIN_TIMEOUT_MS = 1_000;
const STDERR_BUFFER_LIMIT = 8192;

interface JsonRpcRequest {
  id: number;
  method: string;
  params?: unknown;
}

interface JsonRpcResponse {
  id: number;
  result?: unknown;
  error?: { message?: string; code?: string | number; data?: unknown };
}

interface JsonRpcNotification {
  method: string;
  params?: unknown;
}

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/** A response past the provider line cap. Only its request fails; the session stays up. */
export class CodexAppServerResponseTooLargeError extends Error {
  constructor(
    readonly method: string,
    readonly limitBytes: number,
  ) {
    super(`Codex app-server response to ${method} exceeds ${limitBytes} bytes`);
    this.name = "CodexAppServerResponseTooLargeError";
  }
}

// Codex serializes a response with `id` first, so its head names the request.
const OVERSIZED_RESPONSE_HEAD = /^\{"id":(\d+),"result":/;

export class CodexAppServerRpcError extends Error {
  constructor(
    message: string,
    readonly code: string | number | undefined,
    readonly data: unknown,
  ) {
    super(message);
    this.name = "CodexAppServerRpcError";
  }
}

interface CodexAppServerExitDetails {
  exitCode: number | null;
  exitSignal: NodeJS.Signals | null;
  stderr: string;
}

export class CodexAppServerExitError extends Error {
  readonly reason: "sqlite_state_initialization" | "other";
  readonly exitCode: number | null;
  readonly exitSignal: NodeJS.Signals | null;
  readonly stderr: string;

  constructor(details: CodexAppServerExitDetails) {
    const message =
      details.exitCode === 0 && !details.exitSignal
        ? "Codex app-server exited"
        : `Codex app-server exited with code ${details.exitCode ?? "null"} and signal ${details.exitSignal ?? "null"}`;
    super(`${message}\n${details.stderr}`.trim());
    this.name = "CodexAppServerExitError";
    this.exitCode = details.exitCode;
    this.exitSignal = details.exitSignal;
    this.stderr = details.stderr;
    // Codex reports this pre-initialize failure only on stderr, not as a
    // JSON-RPC error. Classify it here so callers branch on a typed reason.
    this.reason =
      details.exitCode === 1 &&
      !details.exitSignal &&
      details.stderr.includes("failed to initialize sqlite state runtime")
        ? "sqlite_state_initialization"
        : "other";
  }
}

type RequestHandler = (params: unknown, requestId: number) => unknown;
type NotificationHandler = (method: string, params: unknown) => void;
type UnexpectedTerminationHandler = (error: Error) => void;

export interface CodexThreadForkParams {
  threadId: string;
  beforeTurnId?: string | null;
  path?: string | null;
  model?: string | null;
  modelProvider?: string | null;
  serviceTier?: string | null;
  cwd?: string | null;
  runtimeWorkspaceRoots?: string[] | null;
  approvalPolicy?: unknown;
  approvalsReviewer?: unknown;
  sandbox?: unknown;
  permissions?: string | null;
  config?: Record<string, unknown> | null;
  baseInstructions?: string | null;
  developerInstructions?: string | null;
  ephemeral?: boolean;
  threadSource?: unknown;
  excludeTurns?: boolean;
  persistExtendedHistory?: boolean;
}

const CodexThreadForkResponseSchema = z
  .object({
    thread: z
      .object({
        id: z.string(),
        sessionId: z.string().optional(),
        forkedFromId: z.string().nullable().optional(),
        turns: z.array(z.unknown()).optional(),
      })
      .passthrough(),
    model: z.string(),
    modelProvider: z.string(),
    serviceTier: z.string().nullable(),
    cwd: z.string(),
    runtimeWorkspaceRoots: z.array(z.string()).optional().default([]),
    instructionSources: z.array(z.string()).optional().default([]),
    approvalPolicy: z.unknown(),
    approvalsReviewer: z.unknown(),
    sandbox: z.unknown(),
    activePermissionProfile: z.unknown().optional(),
    reasoningEffort: z.string().nullable().optional(),
  })
  .passthrough();

export type CodexThreadForkResponse = z.infer<typeof CodexThreadForkResponseSchema>;

export function parseCodexThreadForkResponse(response: unknown): CodexThreadForkResponse {
  return CodexThreadForkResponseSchema.parse(response);
}

export interface CodexThreadRollbackParams {
  threadId: string;
  numTurns: number;
}

const CodexThreadRollbackResponseSchema = z
  .object({
    thread: z
      .object({
        id: z.string(),
        sessionId: z.string().optional(),
        forkedFromId: z.string().nullable().optional(),
        turns: z.array(z.unknown()).optional(),
      })
      .passthrough(),
  })
  .passthrough();

export type CodexThreadRollbackResponse = z.infer<typeof CodexThreadRollbackResponseSchema>;

export function parseCodexThreadRollbackResponse(response: unknown): CodexThreadRollbackResponse {
  return CodexThreadRollbackResponseSchema.parse(response);
}

export interface CodexAppServerTraceContext {
  agentId?: string;
  sessionId?: string;
  turnId?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function isJsonRpcResponse(msg: unknown): msg is JsonRpcResponse {
  if (!isRecord(msg)) return false;
  return typeof msg.id === "number";
}

function isJsonRpcRequest(msg: unknown): msg is JsonRpcRequest {
  if (!isRecord(msg)) return false;
  return typeof msg.id === "number" && typeof msg.method === "string";
}

function isJsonRpcNotification(msg: unknown): msg is JsonRpcNotification {
  if (!isRecord(msg)) return false;
  return typeof msg.method === "string" && msg.id === undefined;
}

function readProviderSessionId(params: unknown): string | undefined {
  if (!isRecord(params)) {
    return undefined;
  }
  return typeof params.threadId === "string" ? params.threadId : undefined;
}

function readProviderTurnId(params: unknown): string | undefined {
  if (!isRecord(params)) {
    return undefined;
  }
  if (typeof params.turnId === "string") {
    return params.turnId;
  }
  const turn = params.turn;
  return isRecord(turn) && typeof turn.id === "string" ? turn.id : undefined;
}

export class CodexAppServerClient {
  private readonly stdoutLineReader: { close(): void };
  private activeProviderRequests = 0;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly requestHandlers = new Map<string, RequestHandler>();
  private notificationHandler: NotificationHandler | null = null;
  private unexpectedTerminationHandler: UnexpectedTerminationHandler | null = null;
  private nextId = 1;
  private disposed = false;
  private stderrBuffer = "";
  private processExit: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  private stdoutClosed = false;
  private childCleanup: Promise<void> | null = null;
  private stdoutDrainTimer: NodeJS.Timeout | null = null;
  private lastWrite = Date.now();
  private resolveTermination!: () => void;
  private readonly terminationPromise = new Promise<void>((resolve) => {
    this.resolveTermination = resolve;
  });

  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly logger: Logger,
    private readonly getTraceContext: () => CodexAppServerTraceContext = () => ({}),
  ) {
    // Split only on LF: U+2028/U+2029 are valid raw characters inside Codex JSON.
    const reader = new ProviderLineReader(
      CODEX_PROVIDER_LINE_BYTES,
      (line) => {
        void this.handleLine(line).catch((error) => {
          this.logger.warn({ error, line }, "Failed to handle Codex app-server stdout line");
        });
      },
      (error) => this.handleStreamLimit(error),
    );
    const onData = (chunk: Buffer | string) => reader.write(chunk);
    child.stdout.on("data", onData);
    this.stdoutLineReader = {
      close: () => {
        reader.close();
        child.stdout.off("data", onData);
      },
    };

    child.stderr.on("data", (chunk) => {
      this.stderrBuffer += chunk.toString();
      if (this.stderrBuffer.length > STDERR_BUFFER_LIMIT) {
        this.stderrBuffer = this.stderrBuffer.slice(-STDERR_BUFFER_LIMIT);
      }
    });

    child.on("error", (err) => {
      this.logger.error({ err }, "Codex app-server child process error");
      this.handleUnexpectedTermination(err);
    });

    for (const stream of [child.stdin, child.stdout, child.stderr]) {
      // Pipe errors are emitted by the stream, not ChildProcess. Keep these
      // listeners after disposal too, since an in-flight write may fail later.
      stream.on("error", (error) => this.handleUnexpectedTermination(error));
    }
    const onStdoutClosed = (): void => {
      reader.end();
      this.stdoutClosed = true;
      // EOF often precedes exit and the last stderr chunk. Keep that diagnostic
      // window bounded, while preventing new requests on the unusable pipe.
      this.scheduleTerminationDrain();
    };
    child.stdout.on("end", onStdoutClosed);
    child.stdout.on("close", onStdoutClosed);

    child.on("exit", (code, signal) => {
      this.processExit = { code, signal };
      // `exit` can precede the final stdout data. Prefer EOF/close so the last
      // response or turn/completed is delivered before termination, but bound
      // the wait when an inherited pipe remains open in a wrapper descendant.
      this.scheduleTerminationDrain();
    });
    child.on("close", (code, signal) => {
      this.processExit ??= { code, signal };
      this.handleUnexpectedTermination(this.createExitError());
    });
  }

  setUnexpectedTerminationHandler(handler: UnexpectedTerminationHandler): void {
    this.unexpectedTerminationHandler = handler;
  }

  get isClosed(): boolean {
    return this.disposed || this.stdoutClosed || this.processExit !== null;
  }

  waitForTermination(): Promise<void> {
    return this.terminationPromise;
  }

  /** Last request, notification, or reply other than the daemon's periodic idle probe. */
  get lastWriteAt(): number {
    return this.lastWrite;
  }

  setNotificationHandler(handler: NotificationHandler): void {
    this.notificationHandler = handler;
  }

  setRequestHandler(method: string, handler: RequestHandler): void {
    this.requestHandlers.set(method, handler);
  }

  hasPendingRequests(): boolean {
    return this.pending.size > 0 || this.activeProviderRequests > 0;
  }

  request(
    method: string,
    params?: unknown,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    purpose?: "idle-probe",
  ): Promise<unknown> {
    if (this.disposed) {
      return Promise.reject(new Error("Codex app-server client is closed"));
    }
    if (this.processExit) {
      return Promise.reject(this.createExitError());
    }
    if (this.stdoutClosed) {
      return Promise.reject(this.createStdoutClosedError());
    }
    const id = this.nextId++;
    const payload: JsonRpcRequest = { id, method, params };
    const serialized = JSON.stringify(payload);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex app-server request timed out for ${method}`));
      }, timeoutMs);
      this.pending.set(id, { method, resolve, reject, timer });
      this.write(`${serialized}\n`, purpose);
    });
  }

  async forkThread(params: CodexThreadForkParams): Promise<CodexThreadForkResponse> {
    return parseCodexThreadForkResponse(await this.request("thread/fork", params));
  }

  async rollbackThread(params: CodexThreadRollbackParams): Promise<CodexThreadRollbackResponse> {
    return parseCodexThreadRollbackResponse(await this.request("thread/rollback", params));
  }

  notify(method: string, params?: unknown): void {
    if (this.disposed) {
      return;
    }
    const payload: JsonRpcNotification = { method, params };
    this.write(`${JSON.stringify(payload)}\n`);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.clearStdoutDrainTimer();
    this.resolveTermination();
    this.unexpectedTerminationHandler = null;
    this.stdoutLineReader.close();
    this.rejectPending(new Error("Codex app-server client is closed"));
    try {
      this.child.stdin.end();
    } catch {
      // ignore
    }
    await this.cleanupChild();
  }

  private cleanupChild(): Promise<void> {
    if (this.childCleanup) return this.childCleanup;
    const cleanup: Promise<void> = this.terminateChild().catch((error) => {
      if (this.childCleanup === cleanup) this.childCleanup = null;
      throw error;
    });
    this.childCleanup = cleanup;
    return cleanup;
  }

  private async terminateChild(): Promise<void> {
    const result = await terminateWithTreeKill(this.child, {
      gracefulTimeoutMs: APP_SERVER_GRACEFUL_SHUTDOWN_TIMEOUT_MS,
      forceTimeoutMs: APP_SERVER_FORCE_SHUTDOWN_TIMEOUT_MS,
      onForceSignal: () => {
        this.logger.warn(
          { timeoutMs: APP_SERVER_GRACEFUL_SHUTDOWN_TIMEOUT_MS },
          "Codex app-server did not exit after SIGTERM; sending SIGKILL",
        );
      },
    });
    if (result === "kill-timeout") {
      throw new Error("Codex app-server did not report exit after SIGKILL");
    }
  }

  private handleStreamLimit(failure: ProviderStreamLimitError): void {
    const responseId = OVERSIZED_RESPONSE_HEAD.exec(failure.lineHead)?.[1];
    const pending = responseId === undefined ? undefined : this.pending.get(Number(responseId));
    if (pending) {
      clearTimeout(pending.timer);
      this.pending.delete(Number(responseId));
      this.logger.warn(
        { method: pending.method, limitBytes: failure.limitBytes },
        "Codex app-server response exceeded the line cap",
      );
      pending.reject(new CodexAppServerResponseTooLargeError(pending.method, failure.limitBytes));
      return;
    }
    // A lost notification or server request cannot be replayed. Fail the session,
    // including live turns with no pending RPC, rather than dropping a stream unit.
    this.stdoutLineReader.close();
    this.handleUnexpectedTermination(failure);
    void this.dispose().catch((err) => {
      this.logger.warn({ err }, "Failed to terminate oversized Codex stdout producer");
    });
  }

  private handleUnexpectedTermination(error: Error): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.clearStdoutDrainTimer();
    this.resolveTermination();
    this.stdoutLineReader.close();
    this.rejectPending(error);
    this.logger.warn(
      {
        ...this.getTraceContext(),
        childPid: this.child.pid,
        exitCode: this.processExit?.code,
        signal: this.processExit?.signal,
        stdoutClosed: this.stdoutClosed,
        err: error,
      },
      "provider.codex.transport.unexpected_termination",
    );
    // A wrapper can outlive its closed pipe. Retire this transport's own child
    // even if the user never sends another message; dispose shares the cleanup.
    if (!this.processExit) {
      void this.reapUnexpectedChild();
    }
    const handler = this.unexpectedTerminationHandler;
    this.unexpectedTerminationHandler = null;
    if (!handler) {
      return;
    }
    try {
      handler(error);
    } catch (handlerError) {
      this.logger.warn({ err: handlerError }, "Codex app-server termination handler threw");
    }
  }

  private createExitError(): CodexAppServerExitError {
    const { code, signal } = this.processExit ?? { code: null, signal: null };
    return new CodexAppServerExitError({
      exitCode: code,
      exitSignal: signal,
      stderr: this.stderrBuffer,
    });
  }

  private async reapUnexpectedChild(): Promise<void> {
    try {
      await this.cleanupChild();
    } catch (error) {
      this.logger.warn(
        { err: error, childPid: this.child.pid },
        "Failed to reap disconnected Codex app-server",
      );
    }
  }

  private createStdoutClosedError(): Error {
    return new Error(
      `Codex app-server stdout closed before the process exited (no exit within ${APP_SERVER_STDOUT_DRAIN_TIMEOUT_MS}ms)\n${this.stderrBuffer}`.trim(),
    );
  }

  private scheduleTerminationDrain(): void {
    if (this.disposed || this.stdoutDrainTimer) return;
    this.stdoutDrainTimer = setTimeout(() => {
      this.handleUnexpectedTermination(
        this.processExit ? this.createExitError() : this.createStdoutClosedError(),
      );
    }, APP_SERVER_STDOUT_DRAIN_TIMEOUT_MS);
    this.stdoutDrainTimer.unref();
  }

  private clearStdoutDrainTimer(): void {
    if (this.stdoutDrainTimer) {
      clearTimeout(this.stdoutDrainTimer);
      this.stdoutDrainTimer = null;
    }
  }

  private write(message: string, purpose?: "idle-probe"): void {
    if (this.isClosed) {
      return;
    }
    if (
      this.child.stdin.destroyed ||
      !this.child.stdin.writable ||
      this.child.stdin.writableEnded
    ) {
      this.handleUnexpectedTermination(new Error("Codex app-server stdin is closed"));
      return;
    }
    if (purpose !== "idle-probe") this.lastWrite = Date.now();
    try {
      this.child.stdin.write(message);
    } catch (error) {
      this.handleUnexpectedTermination(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private rejectPending(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  private writeJsonRpcResponse(response: JsonRpcResponse): void {
    this.write(`${JSON.stringify(response)}\n`);
  }

  private async handleLine(line: string): Promise<void> {
    if (!line.trim()) return;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch (error) {
      this.logger.warn({ error, line }, "Ignoring non-JSON Codex app-server stdout line");
      return;
    }

    if (!isRecord(raw)) {
      this.logger.warn({ line }, "Parsed JSON is not an object");
      return;
    }

    if (isJsonRpcResponse(raw)) {
      const id = raw.id;
      if (raw.result !== undefined || raw.error) {
        const pending = this.pending.get(id);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pending.delete(id);
        if (raw.error) {
          pending.reject(
            new CodexAppServerRpcError(
              raw.error.message ?? "Unknown error",
              raw.error.code,
              raw.error.data,
            ),
          );
        } else {
          pending.resolve(raw.result);
        }
        return;
      }

      if (isJsonRpcRequest(raw)) {
        const request = raw;
        this.traceRawEvent(request);
        const handler = this.requestHandlers.get(request.method);
        try {
          this.activeProviderRequests++;
          const result = handler ? await handler(request.params, request.id) : {};
          this.writeJsonRpcResponse({ id: request.id, result });
        } catch (error) {
          this.writeJsonRpcResponse({
            id: request.id,
            error: { message: error instanceof Error ? error.message : String(error) },
          });
        } finally {
          this.activeProviderRequests--;
        }
        return;
      }
    }

    if (isJsonRpcNotification(raw)) {
      this.traceRawEvent(raw);
      this.notificationHandler?.(raw.method, raw.params);
    }
  }

  private traceRawEvent(raw: JsonRpcRequest | JsonRpcNotification): void {
    const traceContext = this.getTraceContext();
    this.logger.trace(
      {
        provider: "codex",
        agentId: traceContext.agentId,
        sessionId: traceContext.sessionId ?? readProviderSessionId(raw.params),
        turnId: traceContext.turnId ?? readProviderTurnId(raw.params),
        method: raw.method,
        params: raw.params,
        rawEvent: raw,
      },
      "provider.codex.raw_event",
    );
  }
}
