import { getPublicWsUrl } from '../config/urls';

type MessageHandler = (data: Record<string, unknown>) => void;
type ConnectionStateHandler = (connected: boolean) => void;
type ReconnectExhaustedHandler = () => void;

interface PendingRequest {
  resolve: (data: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timeout?: ReturnType<typeof setTimeout>;
}

const REQUEST_TIMEOUT_MS = 20_000;

/**
 * A Deriv API `error` payload, surfaced as a rejection.
 *
 * Extends Error so existing handlers that only read `.message` keep working,
 * while adding the machine-readable `code` callers need to branch on. The API
 * `message` is server-localized and interpolates values (e.g. the symbol name),
 * so it is never a safe branch key — use `code`.
 */
export class DerivApiError extends Error {
  /** API error code, e.g. `AlreadySubscribed`. Empty string when the frame carried none. */
  readonly code: string;
  /** `msg_type` of the response the error arrived on, when the frame carried one. */
  readonly msgType: string | undefined;

  constructor(code: string, message: string, msgType?: string) {
    super(message);
    this.name = 'DerivApiError';
    this.code = code;
    this.msgType = msgType;
  }
}

export function isDerivApiError(value: unknown): value is DerivApiError {
  return value instanceof DerivApiError;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readString(source: Record<string, unknown>, key: string): string | undefined {
  const value = source[key];
  return typeof value === 'string' ? value : undefined;
}

/**
 * Build a DerivApiError from a raw error frame. The message is left empty when
 * the API omits it — callers that render it already supply their own localized
 * fallback, so no English copy is invented here.
 */
function toDerivApiError(data: Record<string, unknown>): DerivApiError {
  const detail = isRecord(data.error) ? data.error : {};
  return new DerivApiError(
    readString(detail, 'code') ?? '',
    readString(detail, 'message') ?? '',
    readString(data, 'msg_type')
  );
}

/**
 * Lightweight WebSocket manager for the Deriv public WS API.
 * Handles connection, reconnection, request/response matching via req_id,
 * and subscription streaming.
 */
export class DerivWS {
  private ws: WebSocket | null = null;
  private reqIdCounter = 0;
  private pendingRequests = new Map<number, PendingRequest>();
  private subscriptionHandlers = new Map<string, MessageHandler>();
  private globalHandlers: MessageHandler[] = [];
  private connectionStateHandlers: ConnectionStateHandler[] = [];
  private reconnectExhaustedHandlers: ReconnectExhaustedHandler[] = [];
  private reconnectAttempts = 0;
  private maxReconnectAttempts = 5;
  private reconnectTimeout: ReturnType<typeof setTimeout> | null = null;
  private pingInterval: ReturnType<typeof setInterval> | null = null;
  private connectionPromise: Promise<void> | null = null;
  private url: string;
  private urlResolver: (() => Promise<string | undefined>) | null = null;
  private isConnecting = false;
  private exhaustedNotified = false;

  constructor(url?: string, urlResolver?: () => Promise<string | undefined>) {
    this.url = url ?? getPublicWsUrl();
    this.urlResolver = urlResolver ?? null;
  }

  /** Supply a fresh-OTP resolver for authenticated reconnects. */
  setUrlResolver(resolver: (() => Promise<string | undefined>) | null): void {
    this.urlResolver = resolver;
  }

  /**
   * Register a listener for connection state changes.
   * Called with `true` on connect and `false` on disconnect.
   * Returns an unsubscribe function.
   */
  onConnectionStateChange(handler: ConnectionStateHandler): () => void {
    this.connectionStateHandlers.push(handler);
    return () => {
      this.connectionStateHandlers = this.connectionStateHandlers.filter((h) => h !== handler);
    };
  }

  onReconnectExhausted(handler: ReconnectExhaustedHandler): () => void {
    this.reconnectExhaustedHandlers.push(handler);
    return () => {
      this.reconnectExhaustedHandlers = this.reconnectExhaustedHandlers.filter((h) => h !== handler);
    };
  }

  private notifyConnectionState(connected: boolean): void {
    for (const handler of this.connectionStateHandlers) {
      handler(connected);
    }
  }

  /**
   * Update the URL used for future reconnections without disrupting the current connection.
   * Call this when an OTP URL is refreshed but the live socket is still healthy.
   */
  updateUrl(url: string): void {
    this.url = url;
  }

  connect(): Promise<void> {
    if (this.ws?.readyState === WebSocket.OPEN) {
      return Promise.resolve();
    }
    // Share the in-flight attempt instead of polling: a failed OTP URL used to
    // leave a polling interval alive forever because `onerror` never opened.
    if (this.connectionPromise) {
      return this.connectionPromise;
    }

    this.isConnecting = true;

    this.connectionPromise = new Promise<void>((resolve, reject) => {
      let socket: WebSocket;
      try {
        socket = new WebSocket(this.url);
      } catch (error) {
        this.isConnecting = false;
        this.connectionPromise = null;
        reject(error instanceof Error ? error : new Error('Invalid WebSocket URL'));
        return;
      }
      this.ws = socket;

      let settled = false;
      const settle = (error?: Error) => {
        if (settled) return;
        settled = true;
        this.isConnecting = false;
        this.connectionPromise = null;
        if (error) reject(error);
        else resolve();
      };

      socket.onopen = () => {
        this.reconnectAttempts = 0;
        this.exhaustedNotified = false;
        this.startPing();
        this.notifyConnectionState(true);
        settle();
      };

      socket.onmessage = (event) => {
        const data = JSON.parse(event.data);
        this.handleMessage(data);
      };

      socket.onerror = () => {
        settle(new Error('WebSocket connection error'));
      };

      socket.onclose = () => {
        this.stopPing();
        this.subscriptionHandlers.clear();
        // Settle in-flight one-shot requests (buy/sell included). Otherwise
        // their promises hang forever and the UI stays stuck on "BUYING…".
        this.pendingRequests.forEach(request => {
          if (request.timeout) clearTimeout(request.timeout);
          request.reject(new Error('WebSocket connection closed'));
        });
        this.pendingRequests.clear();
        this.notifyConnectionState(false);
        settle(new Error('WebSocket connection closed'));
        this.attemptReconnect();
      };
    });

    return this.connectionPromise;
  }

  /**
   * Send a one-shot request and wait for the response matched by req_id.
   */
  send<T = Record<string, unknown>>(payload: Record<string, unknown>): Promise<T> {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        reject(new Error('WebSocket is not connected'));
        return;
      }

      const reqId = ++this.reqIdCounter;
      const message = { ...payload, req_id: reqId };

      const timeout = setTimeout(() => {
        if (this.pendingRequests.delete(reqId)) reject(new Error('Request timed out'));
      }, REQUEST_TIMEOUT_MS);

      this.pendingRequests.set(reqId, {
        resolve: resolve as (data: Record<string, unknown>) => void,
        reject,
        timeout,
      });

      this.ws.send(JSON.stringify(message));
    });
  }

  /**
   * Send a subscription request. The handler is called for every streamed message.
   * Returns a function to unsubscribe, which resolves once the server has
   * acknowledged the `forget` — await it before re-subscribing to the same
   * stream so the two requests cannot collide with `AlreadySubscribed`.
   */
  subscribe(
    payload: Record<string, unknown>,
    handler: MessageHandler
  ): Promise<{ subscriptionId: string | null; unsubscribe: () => Promise<void> }> {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        reject(new Error('WebSocket is not connected'));
        return;
      }

      const reqId = ++this.reqIdCounter;
      const message = { ...payload, subscribe: 1, req_id: reqId };

      this.pendingRequests.set(reqId, {
        resolve: (data) => {
          const subscriptionId = this.extractSubscriptionId(data);
          if (subscriptionId) {
            this.subscriptionHandlers.set(subscriptionId, handler);
          }
          // Also call handler with the initial response
          handler(data);
          resolve({
            subscriptionId,
            unsubscribe: () => {
              if (!subscriptionId) return Promise.resolve();
              this.subscriptionHandlers.delete(subscriptionId);
              // Always resolves: most callers fire this from a React cleanup
              // without awaiting, so a rejection here would surface as an
              // unhandled rejection. Callers await it purely for ordering.
              return this.send({ forget: subscriptionId }).then(
                () => undefined,
                () => undefined
              );
            },
          });
        },
        reject,
      });

      this.ws.send(JSON.stringify(message));
    });
  }

  onMessage(handler: MessageHandler): () => void {
    this.globalHandlers.push(handler);
    return () => {
      this.globalHandlers = this.globalHandlers.filter((h) => h !== handler);
    };
  }

  disconnect(): void {
    this.stopPing();
    if (this.reconnectTimeout) {
      clearTimeout(this.reconnectTimeout);
      this.reconnectTimeout = null;
    }
    this.reconnectAttempts = this.maxReconnectAttempts; // prevent reconnect
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    this.pendingRequests.forEach(request => {
      if (request.timeout) clearTimeout(request.timeout);
      request.reject(new Error('WebSocket connection closed'));
    });
    this.pendingRequests.clear();
    this.subscriptionHandlers.clear();
  }

  get isConnected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  get isConnectingNow(): boolean {
    return this.isConnecting;
  }

  /**
   * Re-establish the socket immediately with a freshly resolved URL. Used when
   * the auth layer replaces a consumed/expired OTP after exhaustion.
   */
  reconnectNow(): void {
    if (this.reconnectTimeout) {
      clearTimeout(this.reconnectTimeout);
      this.reconnectTimeout = null;
    }
    this.reconnectAttempts = 0;
    this.exhaustedNotified = false;
    this.connect().catch(() => {});
  }

  private handleMessage(data: Record<string, unknown>): void {
    // Notify global handlers
    for (const handler of this.globalHandlers) {
      handler(data);
    }

    const reqId = data.req_id as number | undefined;

    // Check for error
    if (data.error) {
      if (reqId && this.pendingRequests.has(reqId)) {
        const pending = this.pendingRequests.get(reqId)!;
        this.pendingRequests.delete(reqId);
        if (pending.timeout) clearTimeout(pending.timeout);
        pending.reject(toDerivApiError(data));
      }
      return;
    }

    // Check if this is a subscription stream
    const subId = this.extractSubscriptionId(data);
    if (subId && this.subscriptionHandlers.has(subId)) {
      this.subscriptionHandlers.get(subId)!(data);
    }

    // Resolve pending one-shot request
    if (reqId && this.pendingRequests.has(reqId)) {
      const pending = this.pendingRequests.get(reqId)!;
      this.pendingRequests.delete(reqId);
      if (pending.timeout) clearTimeout(pending.timeout);
      pending.resolve(data);
    }
  }

  private extractSubscriptionId(data: Record<string, unknown>): string | null {
    // Subscription ID can be in tick.id, subscription.id, or proposal.id
    if (data.subscription && typeof data.subscription === 'object') {
      return (data.subscription as Record<string, string>).id ?? null;
    }
    if (data.tick && typeof data.tick === 'object') {
      return (data.tick as Record<string, string>).id ?? null;
    }
    return null;
  }

  private startPing(): void {
    this.pingInterval = setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ ping: 1 }));
      }
    }, 30000);
  }

  private stopPing(): void {
    if (this.pingInterval) {
      clearInterval(this.pingInterval);
      this.pingInterval = null;
    }
  }

  private attemptReconnect(): void {
    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      if (!this.exhaustedNotified) {
        this.exhaustedNotified = true;
        for (const handler of this.reconnectExhaustedHandlers) handler();
      }
      return;
    }

    this.reconnectAttempts++;
    const delay = Math.min(1000 * Math.pow(2, this.reconnectAttempts), 30000);

    this.reconnectTimeout = setTimeout(async () => {
      this.reconnectTimeout = null;
      // Deriv OTP URLs are single-use. Retrying the consumed URL is what made
      // the app go offline after one dropped connection.
      if (this.urlResolver) {
        try {
          const freshUrl = await this.urlResolver();
          if (freshUrl) this.url = freshUrl;
        } catch {
          // Keep the existing URL for this attempt; the auth layer can still
          // provide a fresh one on the next retry.
        }
      }
      this.connect().catch(() => {});
    }, delay);
  }
}
