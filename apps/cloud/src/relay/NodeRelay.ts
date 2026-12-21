import { getRequestId, jsonError } from "../http";

interface ProxyFrameRequest {
  id?: string;
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string;
}

interface ProxyFrameResponse {
  id?: string;
  status?: number;
  headers?: Record<string, string>;
  body?: string;
  stream?: boolean;
  chunk?: string;
  end?: boolean;
  error?: string;
}

interface PendingRequest {
  resolve: (frame: ProxyFrameResponse, readable?: ReadableStream<Uint8Array>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  writer?: WritableStreamDefaultWriter<Uint8Array>;
}

const HEADERS_TIMEOUT_MS = 180_000;
const STREAM_IDLE_TIMEOUT_MS = 180_000;
const encoder = new TextEncoder();

/**
 * One relay per edge node. The node socket uses the WebSocket Hibernation API, so an idle node
 * costs no Durable Object duration: the runtime answers protocol pings itself and the object is
 * evicted between requests. The socket is recovered with `ctx.getWebSockets()` after a wake.
 *
 * `pending` stays in memory on purpose. It only holds entries while a proxied request is in
 * flight, and each entry keeps an armed timer, which prevents hibernation until it completes.
 */
export class NodeRelay implements DurableObject {
  private readonly ctx: DurableObjectState;
  private pending = new Map<string, PendingRequest>();

  constructor(state: DurableObjectState) {
    this.ctx = state;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const requestId = getRequestId(request);

    if (url.pathname === "/connect") {
      return this.handleAgentConnect(request, requestId);
    }
    if (url.pathname === "/status" && request.method === "GET") {
      return Response.json({ connected: this.nodeSocket() !== null });
    }
    if (url.pathname === "/proxy" && request.method === "POST") {
      return this.handleProxy(request, requestId);
    }
    return jsonError("NOT_FOUND", "Unknown relay endpoint.", requestId, 404);
  }

  /** The newest open node socket, or null when the node is offline. */
  private nodeSocket(): WebSocket | null {
    const open = this.ctx.getWebSockets().filter((ws) => ws.readyState === WebSocket.OPEN);
    return open.length > 0 ? open[open.length - 1] : null;
  }

  private handleAgentConnect(request: Request, requestId: string): Response {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return jsonError("UPGRADE_REQUIRED", "WebSocket upgrade required.", requestId, 426);
    }

    const existing = this.ctx.getWebSockets();
    if (existing.length > 0) {
      for (const old of existing) {
        try {
          old.close(1000, "Replaced by newer node connection");
        } catch {
          // Ignore stale socket close error
        }
      }
      this.rejectAllPending("Node socket replaced");
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server);

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(_ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string") {
      return;
    }
    try {
      this.handleNodeFrame(JSON.parse(message) as ProxyFrameResponse);
    } catch {
      // Ignore malformed frame
    }
  }

  async webSocketClose(ws: WebSocket, _code: number, _reason: string, _wasClean: boolean): Promise<void> {
    this.onNodeGone(ws);
  }

  async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    this.onNodeGone(ws);
  }

  /** Fail in-flight requests only when the closing socket was the last one (not a replaced one). */
  private onNodeGone(ws: WebSocket): void {
    const othersOpen = this.ctx
      .getWebSockets()
      .some((other) => other !== ws && other.readyState === WebSocket.OPEN);
    if (!othersOpen) {
      this.rejectAllPending("Node disconnected");
    }
  }

  private handleNodeFrame(parsed: ProxyFrameResponse): void {
    if (!parsed.id) {
      return;
    }
    const entry = this.pending.get(parsed.id);
    if (!entry) {
      return;
    }

    if (parsed.stream === true) {
      const pipe = new TransformStream<Uint8Array, Uint8Array>();
      entry.writer = pipe.writable.getWriter();
      this.armTimer(parsed.id, entry, STREAM_IDLE_TIMEOUT_MS);
      entry.resolve(parsed, pipe.readable);
      return;
    }

    if (entry.writer) {
      if (typeof parsed.chunk === "string") {
        this.armTimer(parsed.id, entry, STREAM_IDLE_TIMEOUT_MS);
        void entry.writer.write(encoder.encode(parsed.chunk)).catch(() => undefined);
      } else if (parsed.end === true) {
        clearTimeout(entry.timer);
        this.pending.delete(parsed.id);
        void (parsed.error ? entry.writer.abort(new Error(parsed.error)) : entry.writer.close()).catch(
          () => undefined,
        );
      }
      return;
    }

    clearTimeout(entry.timer);
    this.pending.delete(parsed.id);
    entry.resolve(parsed);
  }

  private async handleProxy(request: Request, requestId: string): Promise<Response> {
    const socket = this.nodeSocket();
    if (!socket) {
      return jsonError(
        "NODE_OFFLINE",
        "Target edge node is not connected to the relay.",
        requestId,
        503,
        { retryable: true },
      );
    }

    let payload: ProxyFrameRequest;
    try {
      payload = (await request.json()) as ProxyFrameRequest;
    } catch {
      return jsonError("INVALID_JSON", "Invalid relay proxy payload.", requestId, 400);
    }

    // Always unique: two callers that send the same request ID must never share a reply.
    const frameId = crypto.randomUUID();
    const outbound: ProxyFrameRequest = {
      id: frameId,
      method: payload.method,
      path: payload.path,
      headers: payload.headers ?? {},
      body: payload.body ?? "",
    };

    try {
      const { reply, readable } = await new Promise<{
        reply: ProxyFrameResponse;
        readable?: ReadableStream<Uint8Array>;
      }>((resolve, reject) => {
        const entry: PendingRequest = {
          resolve: (frame, stream) => resolve({ reply: frame, readable: stream }),
          reject,
          timer: setTimeout(() => undefined, 0),
        };
        this.pending.set(frameId, entry);
        this.armTimer(frameId, entry, HEADERS_TIMEOUT_MS);
        try {
          socket.send(JSON.stringify(outbound));
        } catch (err) {
          clearTimeout(entry.timer);
          this.pending.delete(frameId);
          reject(err instanceof Error ? err : new Error("Failed to send frame to node"));
        }
      });

      const responseHeaders = new Headers();
      if (reply.headers) {
        for (const [key, value] of Object.entries(reply.headers)) {
          const lower = key.toLowerCase();
          if (lower === "content-type" || lower === "x-request-id" || lower === "cache-control") {
            responseHeaders.set(lower, value);
          }
        }
      }
      if (!responseHeaders.has("content-type")) {
        responseHeaders.set("content-type", "application/json; charset=utf-8");
      }

      if (readable) {
        return new Response(readable, {
          status: reply.status ?? 200,
          headers: responseHeaders,
        });
      }

      return new Response(reply.body ?? "{}", {
        status: reply.status ?? 200,
        headers: responseHeaders,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Node relay failure.";
      const isTimeout = message.toLowerCase().includes("timed out");
      return jsonError(
        isTimeout ? "NODE_TIMEOUT" : "NODE_RELAY_ERROR",
        message,
        requestId,
        isTimeout ? 504 : 502,
        { retryable: true },
      );
    }
  }

  private armTimer(frameId: string, entry: PendingRequest, timeoutMs: number): void {
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      this.pending.delete(frameId);
      const err = new Error("Edge node request timed out.");
      if (entry.writer) {
        void entry.writer.abort(err).catch(() => undefined);
      } else {
        entry.reject(err);
      }
    }, timeoutMs);
  }

  private rejectAllPending(reason: string): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      const err = new Error(reason);
      if (entry.writer) {
        void entry.writer.abort(err).catch(() => undefined);
      } else {
        entry.reject(err);
      }
      this.pending.delete(id);
    }
  }
}
