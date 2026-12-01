/**
 * Codex app-server JSON-RPC client over private child stdio pipes.
 *
 * The wire envelope codex emits is *not* strict JSON-RPC 2.0 — the
 * `jsonrpc` version field is omitted. Frame routing is by structural probe:
 *   - method + id + params → request
 *   - method + params      → notification
 *   - id + result|error    → response
 */

import {
  createInterface,
  type Interface as ReadlineInterface,
} from 'node:readline';
import type { Readable, Writable } from 'node:stream';

import type {
  ErrResponseEnvelope,
  OkResponseEnvelope,
  RequestEnvelope,
  ResponseEnvelope,
  ServerNotification,
  ServerRequest,
} from './types.js';

export interface CodexRpcClientOptions {
  stdin: Writable;
  stdout: Readable;
}

export type NotificationHandler = (notif: ServerNotification) => void;
export type ServerRequestHandler = (req: ServerRequest) => Promise<unknown>;
export type CloseHandler = (reason: Error) => void;

/**
 * A long-running connection to one codex app-server daemon.
 * One instance per Dispatcher; lifetime matches the dispatcher runtime.
 */
export class CodexRpcClient {
  private readonly stdin: Writable;
  private readonly stdout: Readable;
  private readonly lines: ReadlineInterface;
  private readonly pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();
  private readonly notifHandlers = new Set<NotificationHandler>();
  private readonly closeHandlers: CloseHandler[] = [];
  private serverReqHandler: ServerRequestHandler = async () => {
    throw new Error(
      'codex sent a server-request but no handler is installed. ' +
        'Install one via setServerRequestHandler() before driving turns. ' +
        'See issue #2 "trust model" — approval handlers must fail loudly, not return null.',
    );
  };
  private nextId = 1;
  private closed = false;
  private transportClosed = false;
  private closeReason: Error | null = null;

  constructor(opts: CodexRpcClientOptions) {
    this.stdin = opts.stdin;
    this.stdout = opts.stdout;
    this.lines = createInterface({ input: this.stdout, crlfDelay: Infinity });

    this.lines.on('line', (line) => this.onFrame(line));
    this.lines.once('close', () =>
      this.tearDown(new Error('codex daemon closed the connection')),
    );
    this.lines.on('error', (error) => this.tearDown(error, true));
    this.stdin.on('error', (error) => this.tearDown(error, true));
    this.stdout.on('error', (error) => this.tearDown(error, true));

    if (
      this.stdin.destroyed ||
      this.stdin.writableEnded ||
      this.stdout.destroyed ||
      this.stdout.readableEnded
    ) {
      this.tearDown(new Error('codex daemon closed the connection'), true);
    }
  }

  ready(): Promise<void> {
    if (this.closed) {
      return Promise.reject(
        this.closeReason ?? new Error('codex client closed'),
      );
    }
    return Promise.resolve();
  }

  onNotification(handler: NotificationHandler): () => void {
    this.notifHandlers.add(handler);
    return () => {
      this.notifHandlers.delete(handler);
    };
  }

  /**
   * Install handler for server→client requests (approval, attestation, etc).
   * The handler's return value becomes the response `result`; a throw becomes
   * the response `error.message`.
   *
   * For dreamux MVP this should fail-fast on any approval request — see
   * issue #2 "trust model" (approval-policy=never + fail-fast handler).
   */
  setServerRequestHandler(handler: ServerRequestHandler): void {
    this.serverReqHandler = handler;
  }

  onClose(handler: CloseHandler): void {
    if (this.closed) {
      handler(this.closeReason ?? new Error('codex client closed'));
      return;
    }
    this.closeHandlers.push(handler);
  }

  request<R = unknown>(method: string, params: unknown): Promise<R> {
    if (this.closed || this.stdin.destroyed || this.stdin.writableEnded) {
      return Promise.reject(
        this.closeReason ?? new Error('codex client closed'),
      );
    }
    const id = this.nextId++;
    const envelope: RequestEnvelope = { method, id, params };
    return new Promise<R>((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
      });
      try {
        this.sendFrame(JSON.stringify(envelope));
      } catch (e) {
        this.pending.delete(id);
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  /**
   * Send a JSON-RPC notification (no `id`, no response expected). codex 0.134+
   * uses these for the `initialized` handshake confirmation, among others.
   */
  notify(method: string, params: unknown): void {
    if (this.closed || this.stdin.destroyed || this.stdin.writableEnded) {
      throw this.closeReason ?? new Error('codex client closed');
    }
    const envelope = { method, params };
    this.sendFrame(JSON.stringify(envelope));
  }

  close(): void {
    this.tearDown(new Error('codex client closed by caller'), true);
  }

  private sendFrame(frame: string): void {
    this.stdin.write(`${frame}\n`, (error) => {
      if (error) this.tearDown(error, true);
    });
  }

  private onFrame(text: string): void {
    if (this.closed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (e) {
      this.tearDown(
        new Error(
          `codex daemon sent a non-JSON frame: ${(e as Error).message}`,
        ),
        true,
      );
      return;
    }
    if (typeof parsed !== 'object' || parsed === null) {
      this.tearDown(new Error('codex daemon sent a non-object envelope'), true);
      return;
    }
    const env = parsed as Record<string, unknown>;

    const hasMethod = typeof env['method'] === 'string';
    const hasId = typeof env['id'] === 'number';
    const hasResult = 'result' in env;
    const hasError = 'error' in env;

    if (hasMethod && hasId) {
      this.handleServerRequest(env as unknown as ServerRequest).catch((err) =>
        this.tearDown(
          err instanceof Error ? err : new Error(String(err)),
          true,
        ),
      );
    } else if (hasMethod) {
      this.dispatchNotification(env as unknown as ServerNotification);
    } else if (hasId && (hasResult || hasError)) {
      this.handleResponse(env as unknown as ResponseEnvelope);
    } else {
      this.tearDown(
        new Error('codex daemon sent envelope with neither id nor method'),
        true,
      );
    }
  }

  private handleResponse(env: ResponseEnvelope): void {
    const pending = this.pending.get(env.id);
    if (pending === undefined) return;
    this.pending.delete(env.id);
    if ('error' in env) {
      pending.reject(new Error(env.error.message));
    } else {
      pending.resolve(env.result);
    }
  }

  private dispatchNotification(notif: ServerNotification): void {
    for (const h of this.notifHandlers) {
      try {
        h(notif);
      } catch {
        // Handler throws must not poison the dispatch loop.
      }
    }
  }

  private async handleServerRequest(env: ServerRequest): Promise<void> {
    try {
      const result = await this.serverReqHandler(env);
      if (this.closed) return;
      const reply: OkResponseEnvelope = { id: env.id, result };
      this.sendFrame(JSON.stringify(reply));
    } catch (e) {
      if (this.closed) return;
      const message = e instanceof Error ? e.message : String(e);
      const reply: ErrResponseEnvelope = { id: env.id, error: { message } };
      this.sendFrame(JSON.stringify(reply));
    }
  }

  private tearDown(reason: Error, closeTransport = false): void {
    if (this.closed) return;
    this.closed = true;
    this.closeReason = reason;
    for (const { reject } of this.pending.values()) reject(reason);
    this.pending.clear();
    if (closeTransport && !this.transportClosed) {
      this.transportClosed = true;
      try {
        this.lines.close();
      } catch {
        // Best-effort stream teardown.
      }
      try {
        this.stdin.end();
      } catch {
        // Best-effort stream teardown.
      }
      try {
        this.stdout.destroy();
      } catch {
        // Best-effort stream teardown.
      }
    }
    for (const handler of this.closeHandlers) {
      try {
        handler(reason);
      } catch {
        // Close observers are cleanup hooks; one throw must not mask teardown.
      }
    }
    this.closeHandlers.length = 0;
  }
}
