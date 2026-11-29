import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { MIME, readJsonBody, send } from "./http-utils.js";
import { WebSocket, WebSocketServer } from "ws";

type Role = "presenter" | "audience";

/**
 * Where ink shows. Strokes are always stored under the page they were drawn
 * on; the mode only decides which pages' strokes clients display.
 */
type AnnotationMode = "page" | "label" | "all";
const ANNOTATION_MODES = new Set<AnnotationMode>(["page", "label", "all"]);
const DEFAULT_ANNOTATION_MODE: AnnotationMode = "label";

interface Point {
  x: number;
  y: number;
}

interface Stroke {
  id: string;
  slide: number;
  points: Point[];
  color: string;
  width: number;
  /** Translucent marker ink, drawn beneath pen ink. */
  highlight?: boolean;
}

interface SyncState {
  slide: number;
  frozen: boolean;
  black: boolean;
  /** Whether audience devices may change slides. */
  audienceNav: boolean;
  annotationMode: AnnotationMode;
  viewport: ViewportState;
  strokes: Record<string, Stroke[]>;
}

interface ViewportState {
  scale: number;
  offsetX: number;
  offsetY: number;
}

interface ClientMessage {
  type?: unknown;
  role?: unknown;
  slide?: unknown;
  value?: unknown;
  x?: unknown;
  y?: unknown;
  hidden?: unknown;
  id?: unknown;
  ids?: unknown;
  points?: unknown;
  color?: unknown;
  width?: unknown;
  highlight?: unknown;
  scale?: unknown;
  offsetX?: unknown;
  offsetY?: unknown;
}

const LASER_COLORS = new Set(["#2563eb", "#dc2626", "#16a34a", "#f59e0b"]);

const MAX_STROKE_POINTS = 10_000;
const MAX_STROKES_PER_SLIDE = 2_000;

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isNormalized(value: unknown): value is number {
  return isFiniteNumber(value) && value >= 0 && value <= 1;
}

function parseMessage(data: WebSocket.RawData): ClientMessage | null {
  try {
    const parsed: unknown = JSON.parse(data.toString());
    return parsed && typeof parsed === "object" ? (parsed as ClientMessage) : null;
  } catch {
    return null;
  }
}

function validSlide(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 1;
}

function validPoint(value: unknown): value is Point {
  if (!value || typeof value !== "object") return false;
  const point = value as Partial<Point>;
  return isNormalized(point.x) && isNormalized(point.y);
}

function validViewport(message: ClientMessage): message is ClientMessage & ViewportState {
  return (
    isFiniteNumber(message.scale) && message.scale >= 1 && message.scale <= 4 &&
    isFiniteNumber(message.offsetX) && isFiniteNumber(message.offsetY)
  );
}

function validStroke(message: ClientMessage): message is ClientMessage & {
  id: string;
  slide: number;
  points: Point[];
  color: string;
  width: number;
} {
  return (
    typeof message.id === "string" &&
    message.id.length > 0 &&
    message.id.length <= 100 &&
    validSlide(message.slide) &&
    Array.isArray(message.points) &&
    message.points.length > 0 &&
    message.points.length <= MAX_STROKE_POINTS &&
    message.points.every(validPoint) &&
    typeof message.color === "string" &&
    message.color.length <= 40 &&
    isFiniteNumber(message.width) &&
    message.width > 0 &&
    message.width <= 100
  );
}

function validIds(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= MAX_STROKES_PER_SLIDE &&
    value.every((id) => typeof id === "string" && id.length > 0 && id.length <= 100)
  );
}

function broadcast(clients: Set<WebSocket>, message: object): void {
  const encoded = JSON.stringify(message);
  for (const client of clients) {
    if (client.readyState === WebSocket.OPEN) client.send(encoded);
  }
}

function snapshot(state: SyncState): object {
  return {
    type: "snapshot",
    slide: state.slide,
    frozen: state.frozen,
    black: state.black,
    audienceNav: state.audienceNav,
    annotationMode: state.annotationMode,
    viewport: state.viewport,
    strokes: state.strokes,
  };
}

const MAX_LOGGED_EVENTS = 1_000;
const LONG_POLL_TIMEOUT_MS = 20_000;

interface LoggedEvent {
  seq: number;
  message: object;
}

export interface SyncServer {
  /** HTTP long-poll fallback for networks that block WebSocket upgrades. */
  handleHttp(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<"handled" | "skip">;
  /** Drop all state (e.g. a different PDF was opened) and tell clients. */
  reset(): void;
  /**
   * Tell clients the server is going away. `close` asks audiences to close
   * their window (quit); otherwise they wait for the server to return.
   */
  announceShutdown(close: boolean): void;
  /**
   * End the presentation but keep serving: drop all state and ask audiences
   * to show the waiting screen and close, as on quit.
   */
  endPresentation(): void;
  stop(): Promise<void>;
}

export function attachSyncServer(server: Server): SyncServer {
  const webSocketServer = new WebSocketServer({ server });
  const clients = new Set<WebSocket>();
  const roles = new Map<WebSocket, Role>();
  const initialState = (): SyncState => ({
    slide: 1,
    frozen: false,
    black: false,
    audienceNav: true,
    annotationMode: DEFAULT_ANNOTATION_MODE,
    viewport: { scale: 1, offsetX: 0, offsetY: 0 },
    strokes: {},
  });
  let state = initialState();
  const events: LoggedEvent[] = [];
  let seq = 0;
  const waiters = new Set<() => void>();

  let shuttingDown = false;

  function announceShutdown(close: boolean): void {
    shuttingDown = true;
    publish({ type: "shutdown", close });
  }

  function publish(message: object): void {
    broadcast(clients, message);
    events.push({ seq: ++seq, message });
    if (events.length > MAX_LOGGED_EVENTS) events.shift();
    for (const wake of [...waiters]) wake();
  }

  function applyPresenterMessage(message: ClientMessage): void {
    switch (message.type) {
      case "slide":
        if (!validSlide(message.slide)) return;
        state.slide = message.slide;
        publish({ type: "slide", slide: state.slide });
        break;
      case "viewport":
        if (!validViewport(message)) return;
        state.viewport = {
          scale: message.scale,
          offsetX: message.offsetX,
          offsetY: message.offsetY,
        };
        publish({ type: "viewport", ...state.viewport });
        break;
      case "freeze":
        if (typeof message.value !== "boolean") return;
        state.frozen = message.value;
        publish({ type: "freeze", value: state.frozen });
        break;
      case "black":
        if (typeof message.value !== "boolean") return;
        state.black = message.value;
        publish({ type: "black", value: state.black });
        break;
      case "audience-nav":
        if (typeof message.value !== "boolean") return;
        state.audienceNav = message.value;
        publish({ type: "audience-nav", value: state.audienceNav });
        break;
      case "annotation-mode":
        if (!ANNOTATION_MODES.has(message.value as AnnotationMode)) return;
        state.annotationMode = message.value as AnnotationMode;
        publish({ type: "annotation-mode", value: state.annotationMode });
        break;
      case "cursor":
        if (message.hidden === true) {
          publish({ type: "cursor", hidden: true });
        } else if (isNormalized(message.x) && isNormalized(message.y)) {
          publish({
            type: "cursor",
            x: message.x,
            y: message.y,
            color: LASER_COLORS.has(message.color as string)
              ? message.color
              : "#2563eb",
          });
        }
        break;
      case "stroke":
        if (!validStroke(message)) return;
        {
          const key = String(message.slide);
          const strokes = (state.strokes[key] ??= []);
          const stroke: Stroke = {
            id: message.id,
            slide: message.slide,
            points: message.points,
            color: message.color,
            width: message.width,
            ...(message.highlight === true ? { highlight: true } : {}),
          };
          const index = strokes.findIndex((item) => item.id === message.id);
          if (index >= 0) strokes[index] = stroke;
          else {
            if (strokes.length >= MAX_STROKES_PER_SLIDE) return;
            strokes.push(stroke);
          }
          publish({ type: "stroke", ...stroke });
        }
        break;
      case "erase-stroke":
        if (!validSlide(message.slide) || typeof message.id !== "string") return;
        {
          const key = String(message.slide);
          const strokes = state.strokes[key] ?? [];
          state.strokes[key] = strokes.filter((stroke) => stroke.id !== message.id);
          publish({
            type: "erase-stroke",
            slide: message.slide,
            id: message.id,
          });
        }
        break;
      case "erase-strokes":
        // Scribble-to-erase: the scratch-out and what it covers, at once.
        if (!validSlide(message.slide) || !validIds(message.ids)) return;
        {
          const key = String(message.slide);
          const ids = new Set(message.ids);
          state.strokes[key] = (state.strokes[key] ?? []).filter((stroke) => !ids.has(stroke.id));
          publish({ type: "erase-strokes", slide: message.slide, ids: [...ids] });
        }
        break;
      case "clear-slide":
        if (!validSlide(message.slide)) return;
        delete state.strokes[String(message.slide)];
        publish({ type: "clear-slide", slide: message.slide });
        break;
    }
  }

  /** Audiences may only change slides, and only when the presenter allows it. */
  function applyAudienceMessage(message: ClientMessage): void {
    if (message.type !== "slide" || !validSlide(message.slide)) return;
    if (!state.audienceNav || state.frozen) return;
    state.slide = message.slide;
    // Tagged so the presenter follows it but ignores echoes of its own.
    publish({ type: "slide", slide: state.slide, by: "audience" });
  }

  /** Events after `since`, or a snapshot when the client is new or too far behind. */
  function eventsSince(since: number | null): object[] | null {
    const oldest = events[0]?.seq ?? seq + 1;
    if (since === null || since > seq || since < oldest - 1) return [snapshot(state)];
    if (since === seq) return null;
    return events.filter((event) => event.seq > since).map((event) => event.message);
  }

  function respondPoll(res: ServerResponse, messages: object[]): void {
    send(res, 200, JSON.stringify({ seq, events: messages }), MIME[".json"]);
  }

  async function handleHttp(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<"handled" | "skip"> {
    if (url.pathname !== "/api/sync") return "skip";

    if (req.method === "POST") {
      let body: unknown;
      try {
        body = await readJsonBody(req);
      } catch {
        send(res, 400, "Bad Request");
        return "handled";
      }
      if (body && typeof body === "object") {
        const message = body as ClientMessage;
        if (message.role === "audience") applyAudienceMessage(message);
        else applyPresenterMessage(message);
      }
      send(res, 204, "");
      return "handled";
    }

    if (req.method !== "GET") {
      send(res, 405, "Method Not Allowed");
      return "handled";
    }

    const sinceParam = Number(url.searchParams.get("since") ?? NaN);
    const since = Number.isInteger(sinceParam) ? sinceParam : null;
    const ready = eventsSince(since);
    if (ready) {
      respondPoll(res, ready);
      return "handled";
    }

    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        waiters.delete(finish);
        req.off("close", finish);
        resolve();
      };
      const timer = setTimeout(finish, LONG_POLL_TIMEOUT_MS);
      waiters.add(finish);
      req.on("close", finish);
    });
    if (!res.destroyed) respondPoll(res, eventsSince(since) ?? []);
    return "handled";
  }

  webSocketServer.on("connection", (client) => {
    clients.add(client);
    client.send(JSON.stringify(snapshot(state)));

    client.on("message", (data) => {
      const message = parseMessage(data);
      if (!message) return;

      if (message.type === "hello") {
        if (message.role === "presenter" || message.role === "audience") {
          roles.set(client, message.role);
          client.send(JSON.stringify(snapshot(state)));
        }
        return;
      }

      const role = roles.get(client);
      if (role === "presenter") applyPresenterMessage(message);
      else if (role === "audience") applyAudienceMessage(message);
    });

    client.on("close", () => {
      clients.delete(client);
      roles.delete(client);
    });
    client.on("error", () => {
      clients.delete(client);
      roles.delete(client);
    });
  });

  return {
    handleHttp,
    reset: () => {
      state = initialState();
      publish(snapshot(state));
    },
    announceShutdown,
    endPresentation: () => {
      state = initialState();
      publish({ type: "shutdown", close: true });
    },
    stop: () =>
      new Promise<void>((resolve) => {
        if (!shuttingDown) announceShutdown(false);
        for (const wake of [...waiters]) wake();
        // Graceful close flushes the shutdown message; terminate stragglers.
        for (const client of clients) client.close(1001);
        const timer = setTimeout(() => {
          for (const client of clients) client.terminate();
        }, 500);
        timer.unref();
        webSocketServer.close();
        resolve();
      }),
  };
}
