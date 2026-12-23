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
  it("uses the platform fetch for HTTPS", async () => {
    const platformFetch = vi.fn<typeof fetch>(async () => new Response("platform"));
    const loadConnect = vi.fn();
    const fetchUpstream = createUpstreamFetch({
      fetch: platformFetch,
      onWorkers: () => true,
      loadConnect,
    });
    expect(await (await fetchUpstream("https://192.0.2.10/trips.pb")).text()).toBe("platform");
    expect(loadConnect).not.toHaveBeenCalled();
  });

  it.each([
    [
      "chunked transfer",
      [
        "HTTP/1.1 200 \r\nTransfer-Encoding: chunked\r\n\r\n4\r\nfe",
        "ed\r\n4;a=b\r\nbody\r\n0\r\n\r\n",
      ],
    ],
    ["a close-delimited body", ["HTTP/1.0 200 OK\r\n\r\nfeed", "body"]],
  ])("reads %s", async (_case, chunks) => {
    const response = await socketReplying(chunks).fetchUpstream("http://192.0.2.10/feed");
    expect(await response.text()).toBe("feedbody");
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

  it("fails on a short declared body instead of returning partial bytes", async () => {
    const chunks = ["HTTP/1.1 200 OK\r\nContent-Length: 9\r\n\r\nfeed"];

    const socket = socketReplying(chunks);
    await expect(socket.fetchUpstream("http://192.0.2.10/feed")).rejects.toThrow(
      "over a Workers TCP socket",
    );
    expect(socket.close).toHaveBeenCalled();
  });

  it("honours redirect: follow", async () => {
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
    const response = await fetchUpstream("http://192.0.2.10/feed", { redirect: "follow" });
    expect([response.status, calls]).toEqual([200, 2]);
  });
});
