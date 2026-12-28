import * as Data from "effect/Data";
import type { FeedAuth } from "~/agencies/types";
import { applyFeedAuth } from "~/infrastructure/realtime/feedAuth";
import { EmptyGtfsEntryError, GTFS_MAX_ARCHIVE_BYTES, GtfsArchiveError } from "./archive";

export type StaticGtfsRequestProfile = "browser-navigation";

/** `reason` never contains the URL, so refresh logs can print it. */
export class GtfsDownloadError extends Data.TaggedError("GtfsDownloadError")<{
  readonly reason: string;
  readonly status?: number;
}> {
  static http(status: number): GtfsDownloadError {
    return new GtfsDownloadError({ reason: `HTTP ${status}`, status });
  }

  override get message(): string {
    return `GTFS download failed: ${this.reason}`;
  }
}

/** The download failure inside an error or its cause chain, if there is one. */
export function findGtfsDownloadError(error: unknown): GtfsDownloadError | undefined {
  let current = error;
  for (let depth = 0; current && depth < 5; depth++) {
    if (current instanceof GtfsDownloadError) return current;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/** A failure the publisher or the route to it caused, from an error or its cause chain. */
export function findFeedSourceError(
  error: unknown,
): GtfsDownloadError | GtfsArchiveError | EmptyGtfsEntryError | undefined {
  let current = error;
  for (let depth = 0; current && depth < 5; depth++) {
    if (
      current instanceof GtfsDownloadError ||
      current instanceof GtfsArchiveError ||
      current instanceof EmptyGtfsEntryError
    )
      return current;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/** Types a transport failure from a download. A missing local program is rethrown as it is. */
export function rethrowAsDownloadError(error: unknown): never {
  const code = (error as { code?: unknown } | null)?.code;
  if (findFeedSourceError(error) || code === "ENOENT") throw error;
  throw transportError(error);
}

/** Only the failure's code or name, as runtimes attach the requested URL to the error itself. */
function transportError(error: unknown): GtfsDownloadError {
  const code = (error as { code?: unknown } | null)?.code;
  const name = error instanceof Error ? error.name : "Error";
  return new GtfsDownloadError({
    reason: `network request failed (${typeof code === "string" ? code : name})`,
  });
}

const BROWSER_NAVIGATION_HEADERS: Readonly<Record<string, string>> = {
  "User-Agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
  "Accept-Encoding": "gzip, deflate, br",
  "Sec-Fetch-Dest": "document",
  "Sec-Fetch-Mode": "navigate",
  "Sec-Fetch-Site": "none",
  "Upgrade-Insecure-Requests": "1",
};

/** Runs curl with these arguments and resolves to its stdout. */
export type CurlRunner = (
  args: readonly string[],
  signal: AbortSignal | undefined,
) => Promise<Uint8Array>;

interface BunSpawner {
  spawn(
    command: string[],
    options: {
      env: Record<string, string>;
      stdin: "ignore";
      stdout: "pipe";
      stderr: "ignore";
      signal?: AbortSignal;
    },
  ): { stdout: ReadableStream<Uint8Array>; exited: Promise<number>; kill(): void };
}

/** Room for the header blocks curl prints ahead of the archive. */
const MAX_CURL_OUTPUT_BYTES = GTFS_MAX_ARCHIVE_BYTES + 256 * 1024;

function bunCurl(bun: BunSpawner): CurlRunner {
  return async (args, signal) => {
    signal?.throwIfAborted();
    let child: ReturnType<BunSpawner["spawn"]>;
    try {
      child = bun.spawn(["curl", ...args], {
        // curl needs no other variables, and refresh jobs hold credentials in theirs.
        env: { PATH: process.env.PATH ?? "" },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
        ...(signal ? { signal } : {}),
      });
    } catch {
      throw new GtfsDownloadError({ reason: "curl could not be started; is it installed?" });
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = child.stdout.getReader();
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > MAX_CURL_OUTPUT_BYTES) {
        child.kill();
        throw new Error("GTFS archive exceeds the compressed byte limit");
      }
      chunks.push(chunk.value);
    }
    const code = await child.exited;
    signal?.throwIfAborted();
    if (code !== 0) throw new GtfsDownloadError({ reason: `curl exit ${code}` });
    const output = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      output.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return output;
  };
}

function curlArgs(url: string): string[] {
  return [
    // Must come first: ignore any ~/.curlrc.
    "-q",
    "--silent",
    "--show-error",
    "--globoff",
    "--location",
    "--max-redirs",
    "5",
    "--proto",
    "=http,https",
    "--compressed",
    "--connect-timeout",
    "15",
    "--max-time",
    "120",
    "--include",
    ...Object.entries(BROWSER_NAVIGATION_HEADERS).flatMap(([name, value]) => [
      "--header",
      `${name}: ${value}`,
    ]),
    "--url",
    url,
  ];
}

function headerEnd(bytes: Uint8Array, from: number): number {
  for (let i = from; i + 3 < bytes.length; i++)
    if (bytes[i] === 13 && bytes[i + 1] === 10 && bytes[i + 2] === 13 && bytes[i + 3] === 10)
      return i;
  return -1;
}

/** `curl --location --include` prints one header block per hop, then the final body. */
function parseCurlResponse(bytes: Uint8Array): Response {
  const decoder = new TextDecoder("latin1");
  let offset = 0;
  while (true) {
    const end = headerEnd(bytes, offset);
    if (end < 0) throw new GtfsDownloadError({ reason: "curl returned no HTTP response" });
    const [statusLine = "", ...lines] = decoder.decode(bytes.subarray(offset, end)).split("\r\n");
    const status = Number(/^HTTP\/[\d.]+ (\d{3})/.exec(statusLine)?.[1]);
    if (!status) throw new GtfsDownloadError({ reason: "curl returned no HTTP response" });
    const headers = new Headers();
    for (const line of lines) {
      const colon = line.indexOf(":");
      if (colon > 0) headers.append(line.slice(0, colon), line.slice(colon + 1).trim());
    }
    offset = end + 4;
    const interim = status < 200 || (status >= 300 && status < 400 && headers.has("location"));
    if (interim && decoder.decode(bytes.subarray(offset, offset + 5)) === "HTTP/") continue;
    if (status < 200 || status > 599) throw GtfsDownloadError.http(status);
    // These describe the body on the wire, and `--compressed` has already decoded it.
    headers.delete("content-encoding");
    headers.delete("content-length");
    const empty = status === 204 || status === 205 || status === 304;
    return new Response(empty ? null : bytes.slice(offset), { status, headers });
  }
}

/** The response without its URL or redirect target, either of which may hold a key. */
function withoutRequestUrl(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.delete("location");
  headers.delete("content-location");
  const reader = response.body?.getReader();
  const body = reader
    ? new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const chunk = await reader.read();
            if (chunk.done) controller.close();
            else controller.enqueue(chunk.value);
          } catch (error) {
            throw transportError(error);
          }
        },
        cancel: (reason) => reader.cancel(reason),
      })
    : null;
  return new Response(body, { status: response.status, headers });
}

/**
 * Makes one archive request, adding a declared key only as it is sent. Without its key it fails
 * before any request. The keyed URL stays in here: runtimes put it in network errors and in
 * `Response.url`, so callers get neither.
 */
export async function requestStaticGtfs(
  url: string,
  {
    auth,
    getSecret,
    fetch: fetchImpl,
    ...init
  }: RequestInit & {
    readonly auth?: FeedAuth;
    readonly getSecret?: (name: string) => string | undefined;
    readonly fetch: typeof fetch;
  },
): Promise<Response> {
  if (auth?.type !== "header" && auth?.type !== "query_param" && auth?.type !== "token_login")
    return fetchImpl(url, init);
  if (!auth.secretName || !getSecret?.(auth.secretName))
    throw new GtfsDownloadError({ reason: `${auth.secretName ?? "feed key"} is not set` });
  // A `token_login` caller's own fetch adds the token, so none passes through here.
  const keyed = applyFeedAuth(url, auth, { getSecret, init });
  try {
    // Following a redirect could forward the key to whatever host it names.
    const response = await fetchImpl(keyed.url, { ...keyed.init, redirect: "manual" });
    return withoutRequestUrl(response);
  } catch (error) {
    throw transportError(error);
  }
}

/** The one address on the page's own site that ends as declared, so a second or moved link fails. */
async function linkedArchive(page: Response, pageUrl: string, ending: string): Promise<string> {
  const links = new Set(
    [...(await page.text()).matchAll(/\shref\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)]
      .map((match) => (match[1] ?? match[2]!).replaceAll("&amp;", "&").trim())
      .filter((href) => href.endsWith(ending) && URL.canParse(href, pageUrl))
      .map((href) => new URL(href, pageUrl))
      .filter((link) => link.origin === new URL(pageUrl).origin)
      .map((link) => link.href),
  );
  const [link] = links;
  if (!link || links.size > 1)
    throw new GtfsDownloadError({ reason: `page links ${links.size} archives` });
  return link;
}

/**
 * Downloads a published static GTFS archive; callers check `response.ok`. The
 * `browser-navigation` profile goes through curl under Bun, because bot detection
 * refuses Bun's TLS handshake whatever headers it sends.
 */
export async function fetchStaticGtfs(
  url: string,
  options: {
    readonly profile?: StaticGtfsRequestProfile;
    /** `Accept` for a download without a profile. */
    readonly accept: string;
    /** `url` is a page, and this is how the address it links the archive at ends. */
    readonly archiveLink?: string;
    readonly auth?: FeedAuth;
    readonly getSecret?: (name: string) => string | undefined;
    readonly signal?: AbortSignal;
    readonly fetch?: typeof fetch;
    /** `null` forces fetch; omitted, curl is used when running under Bun. */
    readonly curl?: CurlRunner | null;
  },
): Promise<Response> {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const init = options.signal ? { signal: options.signal } : {};
  if (options.archiveLink !== undefined) {
    const page = await fetchImpl(url, { ...init, headers: { Accept: "text/html" } });
    if (!page.ok) return page;
    const link = await linkedArchive(page, url, options.archiveLink);
    return fetchImpl(link, { ...init, headers: { Accept: options.accept } });
  }
  if (options.profile !== "browser-navigation") {
    const response = await requestStaticGtfs(url, {
      ...init,
      headers: { Accept: options.accept },
      auth: options.auth,
      getSecret: options.getSecret,
      fetch: fetchImpl,
    });
    const { status } = response;
    const { auth } = options;
    if ((status !== 401 && status !== 403) || !auth || !("secretName" in auth)) return response;
    await response.body?.cancel();
    // Only the secret's name, so a refresh log says which one to check.
    throw new GtfsDownloadError({ reason: `HTTP ${status}, check ${auth.secretName}`, status });
  }
  const bun = (globalThis as { Bun?: BunSpawner }).Bun;
  const curl = options.curl === undefined ? bun && bunCurl(bun) : options.curl;
  if (!curl) return fetchImpl(url, { ...init, headers: { ...BROWSER_NAVIGATION_HEADERS } });
  return parseCurlResponse(await curl(curlArgs(url), options.signal));
}
