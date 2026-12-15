import { detectHostingTarget } from "~/infrastructure/env/hostingTarget";
import { logger } from "~/infrastructure/logging/logger";

interface TcpSocket {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
  readonly close: () => Promise<void>;
}

export type SocketConnect = (address: {
  readonly hostname: string;
  readonly port: number;
}) => TcpSocket;

interface UpstreamFetchDependencies {
  readonly fetch: typeof fetch;
  readonly onWorkers: () => boolean;
  readonly loadConnect: () => Promise<SocketConnect>;
}

// Bounds what a socket may buffer; seeded static archives are the largest documents.
const MAX_BODY_BYTES = 32 * 1024 * 1024;
const MAX_HEADER_BYTES = 64 * 1024;
const MAX_REDIRECTS = 5;
const BODILESS_STATUSES = new Set([204, 205, 304]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function bareIpv4HttpUrl(input: RequestInfo | URL): URL | undefined {
  const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (!href.startsWith("http://") || !URL.canParse(href)) return undefined;
  const url = new URL(href);
  return /^\d{1,3}(?:\.\d{1,3}){3}$/u.test(url.hostname) ? url : undefined;
}

/** Incremental view of a socket that refuses to return less than it was asked for. */
function createByteSource(reader: ReadableStreamDefaultReader<Uint8Array>) {
  let buffer = new Uint8Array(0);
  let length = 0;
  let offset = 0;
  const fill = async (): Promise<boolean> => {
    const { done, value } = await reader.read();
    if (done) return false;
    if (length + value.byteLength > buffer.byteLength) {
      const grown = new Uint8Array(
        Math.max(length - offset + value.byteLength, buffer.byteLength * 2),
      );
      grown.set(buffer.subarray(offset, length));
      buffer = grown;
      length -= offset;
      offset = 0;
    }
    buffer.set(value, length);
    length += value.byteLength;
    return true;
  };
  return {
    async line(): Promise<string> {
      for (let scanned = 0; ;) {
        for (let i = offset + scanned; i < length; i += 1) {
          if (buffer[i] !== 10) continue;
          const end = i > offset && buffer[i - 1] === 13 ? i - 1 : i;
          const text = new TextDecoder("latin1").decode(buffer.subarray(offset, end));
          offset = i + 1;
          return text;
        }
        scanned = length - offset;
        if (scanned > MAX_HEADER_BYTES) throw new Error("header line too long");
        if (!(await fill())) throw new Error("connection closed mid-response");
      }
    },
    async take(count: number): Promise<Uint8Array> {
      while (length - offset < count) {
        if (!(await fill())) throw new Error("connection closed mid-response");
      }
      const taken = buffer.slice(offset, offset + count);
      offset += count;
      return taken;
    },
    async rest(): Promise<Uint8Array> {
      while (await fill()) {
        if (length - offset > MAX_BODY_BYTES) throw new Error("response body too large");
      }
      return buffer.slice(offset, length);
    },
  };
}

type ByteSource = ReturnType<typeof createByteSource>;

async function readHead(source: ByteSource) {
  for (;;) {
    const match = /^HTTP\/1\.[01] (\d{3})(?: (.*))?$/u.exec(await source.line());
    if (!match) throw new Error("malformed status line");
    const headers = new Headers();
    let size = 0;
    for (let line = await source.line(); line !== ""; line = await source.line()) {
      size += line.length;
      if (size > MAX_HEADER_BYTES) throw new Error("response headers too large");
      const colon = line.indexOf(":");
      if (colon < 1) throw new Error("malformed header line");
      headers.append(line.slice(0, colon), line.slice(colon + 1).trim());
    }
    const status = Number(match[1]);
    if (status >= 200) return { status, statusText: match[2] ?? "", headers };
  }
}

async function readChunkedBody(source: ByteSource): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const sizeText = (await source.line()).split(";", 1)[0]!.trim();
    if (!/^[0-9a-f]+$/iu.test(sizeText)) throw new Error("malformed chunk size");
    const size = Number.parseInt(sizeText, 16);
    if (size === 0) break;
    total += size;
    if (total > MAX_BODY_BYTES) throw new Error("response body too large");
    chunks.push(await source.take(size));
    if ((await source.line()) !== "") throw new Error("malformed chunk terminator");
  }
  while ((await source.line()) !== "");
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

async function readBody(source: ByteSource, headers: Headers): Promise<Uint8Array> {
  const encoding = headers.get("Content-Encoding")?.toLowerCase();
  if (encoding !== undefined && encoding !== "identity")
    throw new Error(`unsupported content encoding ${encoding}`);
  const transfer = headers.get("Transfer-Encoding")?.toLowerCase();
  if (transfer !== undefined) {
    if (transfer !== "chunked") throw new Error(`unsupported transfer encoding ${transfer}`);
    return readChunkedBody(source);
  }
  const declared = headers.get("Content-Length");
  if (declared === null) return source.rest();
  if (!/^\d+$/u.test(declared)) throw new Error("malformed content length");
  if (Number(declared) > MAX_BODY_BYTES) throw new Error("response body too large");
  return source.take(Number(declared));
}

function requestHead(url: URL, method: string, source: Headers): Uint8Array {
  const headers = new Headers(source);
  for (const name of ["connection", "content-length", "transfer-encoding", "host"])
    headers.delete(name);
  headers.set("accept-encoding", "identity");
  headers.set("connection", "close");
  const lines = [`${method} ${url.pathname}${url.search} HTTP/1.1`, `host: ${url.host}`];
  for (const [name, value] of headers) lines.push(`${name}: ${value}`);
  return new TextEncoder().encode(`${lines.join("\r\n")}\r\n\r\n`);
}

async function exchange(connect: SocketConnect, url: URL, request: Request): Promise<Response> {
  const { signal } = request;
  signal.throwIfAborted();
  const socket = connect({ hostname: url.hostname, port: Number(url.port || 80) });
  const reader = socket.readable.getReader();
  const writer = socket.writable.getWriter();
  let onAbort = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([
      aborted,
      (async () => {
        await writer.write(requestHead(url, request.method, request.headers));
        const source = createByteSource(reader);
        const { status, statusText, headers } = await readHead(source);
        const bodiless = request.method === "HEAD" || BODILESS_STATUSES.has(status);
        const body = bodiless ? null : await readBody(source, headers);
        if (body !== null) {
          headers.delete("Transfer-Encoding");
          headers.set("Content-Length", String(body.byteLength));
        }
        return new Response(body as BodyInit | null, { status, statusText, headers });
      })(),
    ]);
  } catch (cause) {
    if (signal.aborted) throw signal.reason;
    const message = `GET ${url.origin} failed over a Workers TCP socket: ${
      cause instanceof Error ? cause.message : String(cause)
    }`;
    logger.warn("upstreamFetch: bare-IP feed request failed", { error: message });
    throw new TypeError(message, { cause });
  } finally {
    signal.removeEventListener("abort", onAbort);
    void socket.close().catch(() => {});
  }
}

/**
 * Workers' fetch() answers any request to a bare IP address with `403 error code: 1003`,
 * so plain-HTTP IPv4 GETs go over a TCP socket there.
 */
export function createUpstreamFetch(dependencies: UpstreamFetchDependencies): typeof fetch {
  const upstream = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    let url = bareIpv4HttpUrl(input);
    if (url === undefined || !dependencies.onWorkers()) return dependencies.fetch(input, init);
    let request = new Request(input, init);
    if (request.method !== "GET" && request.method !== "HEAD") return dependencies.fetch(request);
    const connect = await dependencies.loadConnect();
    for (let redirects = 0; ; redirects += 1) {
      const response = await exchange(connect, url, request);
      const location = response.headers.get("Location");
      if (!REDIRECT_STATUSES.has(response.status) || location === null) return response;
      if (request.redirect === "manual") return response;
      if (request.redirect === "error" || redirects >= MAX_REDIRECTS)
        throw new TypeError(`Redirect refused from ${url.origin}`);
      const next = new URL(location, url);
      const headers = new Headers(request.headers);
      if (next.origin !== url.origin) {
        headers.delete("Authorization");
        headers.delete("Cookie");
      }
      request = new Request(next, { method: request.method, headers, signal: request.signal });
      url = bareIpv4HttpUrl(next);
      if (url === undefined) return dependencies.fetch(request);
    }
  };
  return upstream as typeof fetch;
}

/** Server-side fetch for operator sources. Calls the platform fetch with its receiver intact. */
export const upstreamFetch = createUpstreamFetch({
  fetch: (...args) => globalThis.fetch(...args),
  onWorkers: () => detectHostingTarget() === "cloudflare",
  loadConnect: async () => {
    // Assembled so non-workerd bundlers and test runners never resolve the workerd-only module.
    const specifier = "cloudflare" + ":sockets";
    const module = (await import(/* @vite-ignore */ specifier)) as { connect: SocketConnect };
    return module.connect;
  },
});
