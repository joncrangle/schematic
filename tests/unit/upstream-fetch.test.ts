import { describe, expect, it, vi } from "vitest";
import { createUpstreamFetch, type SocketConnect } from "~/infrastructure/http/upstreamFetch";

const bytes = (text: string) => new TextEncoder().encode(text);

function socketReplying(chunks: readonly string[], options: { readonly hang?: boolean } = {}) {
  const written: Uint8Array[] = [];
  const close = vi.fn(async () => {});
  const connect = vi.fn<SocketConnect>(() => ({
    readable: new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(bytes(chunk));
        if (!options.hang) controller.close();
      },
    }),
    writable: new WritableStream<Uint8Array>({
      write(chunk) {
        written.push(chunk);
      },
    }),
    close,
  }));
  const platformFetch = vi.fn<typeof fetch>(async () => new Response("platform"));
  const fetchUpstream = createUpstreamFetch({
    fetch: platformFetch,
    onWorkers: () => true,
    loadConnect: async () => connect,
  });
  return {
    fetchUpstream,
    connect,
    close,
    platformFetch,
    sent: () => written.map((chunk) => new TextDecoder().decode(chunk)).join(""),
  };
}

describe("createUpstreamFetch", () => {
  it.each([
    ["off Workers", "http://192.0.2.10/trips.pb", false],
    ["a hostname", "http://feeds.example/trips.pb", true],
    ["HTTPS", "https://192.0.2.10/trips.pb", true],
  ])("uses the platform fetch for %s", async (_case, url, onWorkers) => {
    const platformFetch = vi.fn<typeof fetch>(async () => new Response("platform"));
    const loadConnect = vi.fn();
    const fetchUpstream = createUpstreamFetch({
      fetch: platformFetch,
      onWorkers: () => onWorkers,
      loadConnect,
    });
    expect(await (await fetchUpstream(url)).text()).toBe("platform");
    expect(loadConnect).not.toHaveBeenCalled();
  });

  it("sends a GET over a socket to a bare IPv4 HTTP host", async () => {
    const socket = socketReplying(["HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\nfeed"]);
    const response = await socket.fetchUpstream("http://192.0.2.10:8080/rt/trips?x=1", {
      headers: { Accept: "application/x-protobuf" },
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("feed");
    expect(socket.connect).toHaveBeenCalledWith({ hostname: "192.0.2.10", port: 8080 });
    expect(socket.sent()).toMatch(/^GET \/rt\/trips\?x=1 HTTP\/1\.1\r\n/u);
    expect(socket.sent()).toContain("host: 192.0.2.10:8080\r\n");
    expect(socket.sent()).toContain("accept: application/x-protobuf\r\n");
    expect(socket.platformFetch).not.toHaveBeenCalled();
    expect(socket.close).toHaveBeenCalled();
  });

  it.each([
    [
      "a declared length split across reads",
      ["HTTP/1.1 200 OK\r\nConte", "nt-Length: 8\r\n\r\nfeed", "body"],
    ],
    [
      "chunked transfer",
      [
        "HTTP/1.1 200 \r\nTransfer-Encoding: chunked\r\n\r\n4\r\nfe",
        "ed\r\n4;a=b\r\nbody\r\n0\r\n\r\n",
      ],
    ],
    ["a close-delimited body", ["HTTP/1.0 200 OK\r\n\r\nfeed", "body"]],
    [
      "an interim response first",
      ["HTTP/1.1 103 Early Hints\r\n\r\nHTTP/1.1 200 OK\r\nContent-Length: 8\r\n\r\nfeedbody"],
    ],
  ])("reads %s", async (_case, chunks) => {
    const response = await socketReplying(chunks).fetchUpstream("http://192.0.2.10/feed");
    expect(await response.text()).toBe("feedbody");
  });

  it("finishes at the end of the message when the server keeps the connection open", async () => {
    const socket = socketReplying(["HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\nfeed"], {
      hang: true,
    });
    expect(await (await socket.fetchUpstream("http://192.0.2.10/feed")).text()).toBe("feed");
  });

  it("returns a bodiless revalidation response", async () => {
    const socket = socketReplying(['HTTP/1.1 304 Not Modified\r\nETag: "a"\r\n\r\n'], {
      hang: true,
    });
    const response = await socket.fetchUpstream("http://192.0.2.10/feed");
    expect([response.status, response.headers.get("ETag"), response.body]).toEqual([
      304,
      '"a"',
      null,
    ]);
  });

  it.each([
    ["a short declared body", ["HTTP/1.1 200 OK\r\nContent-Length: 9\r\n\r\nfeed"]],
    [
      "an unterminated chunked body",
      ["HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4\r\nfeed\r\n"],
    ],
    ["a connection closed before the headers end", ["HTTP/1.1 200 OK\r\nContent-Le"]],
    ["a body over the size cap", ["HTTP/1.1 200 OK\r\nContent-Length: 999999999\r\n\r\n"]],
  ])("fails on %s instead of returning partial bytes", async (_case, chunks) => {
    const socket = socketReplying(chunks);
    await expect(socket.fetchUpstream("http://192.0.2.10/feed")).rejects.toThrow(
      "over a Workers TCP socket",
    );
    expect(socket.close).toHaveBeenCalled();
  });

  it("closes the socket and rejects with the abort reason", async () => {
    const socket = socketReplying([], { hang: true });
    const controller = new AbortController();
    const pending = socket.fetchUpstream("http://192.0.2.10/feed", { signal: controller.signal });
    await vi.waitFor(() => expect(socket.connect).toHaveBeenCalled());
    controller.abort(new Error("caller gave up"));
    await expect(pending).rejects.toThrow("caller gave up");
    expect(socket.close).toHaveBeenCalled();
  });

  it.each([
    ["follow", 200, 2],
    ["manual", 302, 1],
  ] as const)("honours redirect: %s", async (redirect, status, connections) => {
    let calls = 0;
    const connect: SocketConnect = () => {
      calls += 1;
      const reply =
        calls === 1
          ? "HTTP/1.1 302 Found\r\nLocation: /moved\r\nContent-Length: 0\r\n\r\n"
          : "HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\nfeed";
      return {
        readable: new Response(reply).body!,
        writable: new WritableStream<Uint8Array>(),
        close: async () => {},
      };
    };
    const fetchUpstream = createUpstreamFetch({
      fetch: vi.fn(),
      onWorkers: () => true,
      loadConnect: async () => connect,
    });
    const response = await fetchUpstream("http://192.0.2.10/feed", { redirect });
    expect([response.status, calls]).toEqual([status, connections]);
  });
});
