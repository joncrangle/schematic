import type { SocketFeed } from "~/agencies/types";
import { walkFeedMessage } from "./feedMessageWalk";
import { ProtobufReader } from "./ProtobufReader";

/** Covers a cold connection; the socket is closed by then whatever has arrived. */
const SOCKET_TIMEOUT_MS = 4_000;
/** Always sent, because Bun and Workers name no client and publishers refuse that. */
const USER_AGENT = "Schematic/1.0";

type FeedKind = "trip_updates" | "vehicle_positions";
/** The FeedEntity field holding each kind, and the field of its VehicleDescriptor. */
const KINDS: Readonly<Record<number, { readonly kind: FeedKind; readonly vehicleField: number }>> =
  {
    3: { kind: "trip_updates", vehicleField: 3 },
    4: { kind: "vehicle_positions", vehicleField: 8 },
  };

export interface DeclaredSocketFeed {
  readonly url: string;
  readonly kinds: readonly FeedKind[];
  readonly socket: SocketFeed;
}

/** Opens a socket whose listeners can still be added before its first message. */
export type OpenSocket = (url: string, signal: AbortSignal) => Promise<WebSocket>;

/** The nested message at `field`, or undefined. */
function nested(message: ProtobufReader, field: number): ProtobufReader | undefined {
  while (message.hasMore()) {
    const tag = message.readTag();
    if (!tag) break;
    if (tag[0] === field && tag[1] === 2) return message.readSubReader();
    message.skip(tag[1]);
  }
  return undefined;
}

/** The kinds a frame's entities hold. A frame without entities can't say which kind it is. */
function frameKinds(frame: Uint8Array): ReadonlySet<FeedKind> {
  const kinds = new Set<FeedKind>();
  let hasHeader = false;
  walkFeedMessage(frame, {
    onHeader: () => {
      hasHeader = true;
    },
    onEntity: (entity) => {
      while (entity.hasMore()) {
        const tag = entity.readTag();
        if (!tag) break;
        const found = KINDS[tag[0]];
        if (found && tag[1] === 2) kinds.add(found.kind);
        entity.skip(tag[1]);
      }
    },
  });
  if (!hasHeader) throw new Error("Feed socket sent something other than a FeedMessage");
  return kinds;
}

/** Whether an entity's VehicleDescriptor ID ends as the publisher's timetable copies do. */
function isTimetableCopy(entity: ProtobufReader, suffix: string): boolean {
  while (entity.hasMore()) {
    const tag = entity.readTag();
    if (!tag) break;
    const found = KINDS[tag[0]];
    if (!found || tag[1] !== 2) {
      entity.skip(tag[1]);
      continue;
    }
    const vehicle = nested(entity.readSubReader(), found.vehicleField);
    if (!vehicle) continue;
    while (vehicle.hasMore()) {
      const field = vehicle.readTag();
      if (!field) break;
      if (field[0] === 1 && field[1] === 2) return vehicle.readString().trim().endsWith(suffix);
      vehicle.skip(field[1]);
    }
  }
  return false;
}

/**
 * The frame without its timetable copies. An unreadable entity stays for the decoder to judge, but
 * a frame cut short throws, since its last entity would swallow the frame joined after it.
 */
function withoutTimetableCopies(frame: Uint8Array, suffix: string | undefined): Uint8Array {
  const reader = new ProtobufReader(frame);
  const kept: Uint8Array[] = [];
  let start = 0;
  while (reader.hasMore()) {
    const tag = reader.readTag();
    if (!tag) break;
    let isCopy = false;
    if (tag[0] === 2 && tag[1] === 2) {
      const entity = reader.readSubReader();
      try {
        isCopy = suffix !== undefined && isTimetableCopy(entity, suffix);
      } catch {
        isCopy = false;
      }
    } else reader.skip(tag[1]);
    if (!isCopy) kept.push(frame.subarray(start, reader.getOffset()));
    start = reader.getOffset();
  }
  return concat(kept);
}

/** FeedMessages joined byte for byte are one FeedMessage holding every entity. */
function concat(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const joined = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.length;
  }
  return joined;
}

const openSocket: OpenSocket = async (url, signal) => {
  if ("WebSocketPair" in globalThis) {
    // Only an upgrade request carries headers on Workers.
    const response = (await fetch(url, {
      headers: { Upgrade: "websocket", "User-Agent": USER_AGENT },
      signal,
    })) as Response & { readonly webSocket?: (WebSocket & { accept(): void }) | null };
    const socket = response.webSocket;
    if (!socket) {
      await response.body?.cancel();
      throw new Error(`HTTP ${response.status} opening a feed socket`);
    }
    socket.binaryType = "arraybuffer";
    socket.accept();
    return socket;
  }
  const BunWebSocket = WebSocket as unknown as new (
    url: string,
    options: { readonly headers: Readonly<Record<string, string>> },
  ) => WebSocket;
  const socket = new BunWebSocket(url.replace(/^http/, "ws"), {
    headers: { "User-Agent": USER_AGENT },
  });
  socket.binaryType = "arraybuffer";
  return new Promise((resolve, reject) => {
    const settle = (finish: () => void) => {
      signal.removeEventListener("abort", onAbort);
      socket.removeEventListener("open", onOpen);
      socket.removeEventListener("close", onClose);
      finish();
    };
    const onAbort = () =>
      settle(() => {
        socket.close();
        reject(signal.reason);
      });
    const onOpen = () => settle(() => resolve(socket));
    const onClose = () => settle(() => reject(new Error("Feed socket refused")));
    signal.addEventListener("abort", onAbort, { once: true });
    socket.addEventListener("open", onOpen);
    socket.addEventListener("close", onClose);
  });
};

/**
 * One connection: subscribe, take the first frame of every declared kind, close.
 *
 * Fails unless every kind arrives, because silence is no evidence of an empty network. A frame
 * without entities stands for a kind only when it is the last one missing.
 */
async function readSocketFeed(
  { url, kinds, socket: declared }: DeclaredSocketFeed,
  signal: AbortSignal,
  open: OpenSocket,
): Promise<Uint8Array<ArrayBuffer>> {
  signal.throwIfAborted();
  const socket = await open(url, signal);
  const frames = new Map<FeedKind, Uint8Array>();
  let blank: Uint8Array | undefined;
  let stop: (() => void) | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => reject(signal.reason);
      const onClose = () => reject(new Error("Feed socket closed before every frame arrived"));
      const onMessage = ({ data }: MessageEvent) => {
        if (!(data instanceof ArrayBuffer)) return;
        try {
          const frame = new Uint8Array(data);
          const found = frameKinds(frame);
          if (found.size === 0) blank ??= frame;
          for (const kind of found) if (!frames.has(kind)) frames.set(kind, frame);
          const missing = kinds.filter((kind) => !frames.has(kind));
          if (missing.length === 1 && frames.size > 0 && blank) frames.set(missing[0]!, blank);
          if (kinds.every((kind) => frames.has(kind))) resolve();
        } catch (cause) {
          reject(cause);
        }
      };
      stop = () => {
        signal.removeEventListener("abort", onAbort);
        socket.removeEventListener("message", onMessage);
        socket.removeEventListener("close", onClose);
        socket.removeEventListener("error", onClose);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      socket.addEventListener("message", onMessage);
      socket.addEventListener("close", onClose);
      socket.addEventListener("error", onClose);
      if (signal.aborted) onAbort();
      else socket.send(JSON.stringify(declared.subscribe));
    });
  } finally {
    stop?.();
    try {
      socket.close(1000);
    } catch {
      // Already closed by the publisher.
    }
  }
  const parts = [...new Set(kinds.map((kind) => frames.get(kind)!))];
  return concat(parts.map((frame) => withoutTimetableCopies(frame, declared.timetableCopySuffix)));
}

/**
 * Answers a declared socket feed's URL with the bytes of one socket read, and passes every other
 * request on. It sits under the poller, so all readers of one interval share one connection.
 */
export function createSocketFeedFetch(
  feeds: readonly DeclaredSocketFeed[],
  fallback: typeof fetch,
  open: OpenSocket = openSocket,
  timeoutMs = SOCKET_TIMEOUT_MS,
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const feed = feeds.find((candidate) => new URL(candidate.url).href === new URL(url).href);
    if (!feed) return fallback(input, init);
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
    return new Response(await readSocketFeed(feed, signal, open), {
      headers: { "Content-Type": "application/x-protobuf" },
    });
  }) as typeof fetch;
}
