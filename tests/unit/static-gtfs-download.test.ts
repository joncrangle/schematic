import { inspect } from "node:util";
import * as Schema from "effect/Schema";
import { describe, expect, it, vi } from "vitest";
import { allProviders } from "~/agencies/registry";
import { StaticGtfsFeedSchema } from "~/agencies/types";
import { readGtfsArchiveResponse } from "~/infrastructure/gtfs/archive";
import { fetchStaticGtfs } from "~/infrastructure/gtfs/download";

const url = "https://example.test/gtfs";
const text = (value: string) => new TextEncoder().encode(value);

describe("fetchStaticGtfs", () => {
  it("returns the final response of a redirected curl download", async () => {
    const curl = vi.fn(async () =>
      text(
        "HTTP/2 302 \r\nlocation: https://example.test/document\r\ncontent-length: 174\r\n\r\n" +
          'HTTP/2 200 \r\ncontent-type: application/zip\r\netag: "v2"\r\ncontent-encoding: gzip\r\n\r\n' +
          "PK\r\n\r\nbody",
      ),
    );
    const response = await fetchStaticGtfs(url, {
      profile: "browser-navigation",
      accept: "*/*",
      curl,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("etag")).toBe('"v2"');
    // curl has already decoded the body.
    expect(response.headers.get("content-encoding")).toBeNull();
    expect(await response.text()).toBe("PK\r\n\r\nbody");
    expect(curl).toHaveBeenCalledWith(
      expect.arrayContaining(["Sec-Fetch-Mode: navigate", "--location", url]),
      undefined,
    );
  });

  it("returns a blocked curl download with its HTTP status", async () => {
    const response = await fetchStaticGtfs(url, {
      profile: "browser-navigation",
      accept: "*/*",
      curl: async () => text("HTTP/2 403 \r\ncontent-type: text/html\r\n\r\ndenied"),
    });
    expect(response.status).toBe(403);
    expect(response.ok).toBe(false);
  });

  describe("with a page that links the archive", () => {
    const link = (href: string) => `<p>Get the <a href="${href}" target="_blank">schedule</a></p>`;
    const download = (page: string) => {
      const fetch = vi.fn(async (requested: string) =>
        requested === url ? new Response(page) : new Response(`PK ${requested}`),
      );
      const response = fetchStaticGtfs(url, {
        accept: "*/*",
        archiveLink: "feed.zip",
        fetch: fetch as unknown as typeof globalThis.fetch,
      });
      return { fetch, response };
    };

    it("follows the one link that ends as declared", async () => {
      const page = link("/files/map.pdf") + link("/files/a1.zip?v=2&amp;name=feed.zip").repeat(2);
      const response = await download(page).response;
      expect(await response.text()).toBe("PK https://example.test/files/a1.zip?v=2&name=feed.zip");
    });

    it.each([
      ["no such link", link("/files/map.pdf")],
      ["two archives", link("/a/feed.zip") + link("/b/feed.zip")],
      ["an archive on another site", link("https://elsewhere.test/feed.zip")],
    ])("fails on a page with %s", async (_, page) => {
      const { fetch, response } = download(page);
      await expect(response).rejects.toThrow("GTFS download failed: page links");
      expect(fetch).toHaveBeenCalledOnce();
    });
  });

  it("sends a declared key as a header without following redirects, and never asks without it", async () => {
    const auth = { type: "header", headerName: "api_key", secretName: "FEED_TEST_KEY" } as const;
    const fetch = vi.fn(async () => new Response(null, { status: 302 }));
    const download = (key?: string) =>
      fetchStaticGtfs(url, { accept: "*/*", auth, getSecret: () => key, fetch });

    await expect(download()).rejects.toThrow("GTFS download failed: FEED_TEST_KEY is not set");
    expect(fetch).not.toHaveBeenCalled();

    expect((await download("secret")).status).toBe(302);
    const [, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(new Headers(init.headers).get("api_key")).toBe("secret");
    expect(init.redirect).toBe("manual");
  });

  describe("with a key in the query", () => {
    const KEY = "k3y&value";
    const auth = {
      type: "query_param",
      parameterName: "token",
      secretName: "FEED_TEST_KEY",
    } as const;
    const download = (fetch: (url: string, init?: RequestInit) => Promise<Response>, key = KEY) =>
      fetchStaticGtfs(url, {
        accept: "*/*",
        auth,
        getSecret: () => key,
        fetch: fetch as unknown as typeof globalThis.fetch,
      });
    /** Everything a log could print about a value, its hidden fields and causes included. */
    const printed = (value: unknown) => inspect(value, { depth: 10, showHidden: true });
    /** As Bun reports a failed request: the whole URL sits in the error's `path`. */
    const networkError = (path: string, code = "ECONNREFUSED") =>
      Object.assign(new TypeError(`Unable to connect to ${path}`), { code, path });
    const expectNoKey = (value: unknown) => {
      expect(printed(value)).not.toContain("k3y");
    };

    it("adds the key only to the request, and refuses to ask without it", async () => {
      const fetch = vi.fn(async (_url: string, _init?: RequestInit) => new Response("PK"));
      await expect(download(fetch, "")).rejects.toThrow(
        "GTFS download failed: FEED_TEST_KEY is not set",
      );
      expect(fetch).not.toHaveBeenCalled();

      expect(await (await download(fetch)).text()).toBe("PK");
      const [requested, init] = fetch.mock.calls[0]!;
      expect(new URL(requested).searchParams.get("token")).toBe(KEY);
      expect(init?.redirect).toBe("manual");
    });

    it.each([401, 403])(
      "names the secret, not the key, when the host answers %i",
      async (status) => {
        const error = await download(async () => new Response(KEY, { status })).catch(
          (caught: unknown) => caught,
        );
        expect(error).toMatchObject({
          message: `GTFS download failed: HTTP ${status}, check FEED_TEST_KEY`,
          status,
        });
        expectNoKey(error);
      },
    );

    it("returns a response that names neither the request nor a redirect target", async () => {
      const response = await download(async (requested) => {
        const redirect = new Response(null, {
          status: 302,
          headers: { location: `https://elsewhere.test/?from=${requested}`, etag: '"v1"' },
        });
        Object.defineProperty(redirect, "url", { value: requested });
        return redirect;
      });
      expect(response.status).toBe(302);
      expect(response.headers.get("etag")).toBe('"v1"');
      expect(response.url).toBe("");
      expectNoKey([...response.headers]);
    });

    it.each(["ECONNREFUSED", "ENOENT"])("reports %s without the requested URL", async (code) => {
      const error = await download(async (requested) => {
        throw networkError(requested, code);
      }).catch((caught: unknown) => caught);
      expect((error as Error).message).toBe(
        `GTFS download failed: network request failed (${code})`,
      );
      expectNoKey(error);
    });

    it("reports a body that breaks off without the requested URL", async () => {
      const response = await download(
        async (requested) =>
          new Response(
            new ReadableStream({
              pull: () => {
                throw networkError(requested, "ECONNRESET");
              },
            }),
          ),
      );
      const error = await readGtfsArchiveResponse(response).catch((caught: unknown) => caught);
      expect((error as Error).message).toContain("ECONNRESET");
      expectNoKey(error);
    });
  });

  it.each([
    ["a key already in the URL", { url: `${url}?token=abc` }],
    ["no secret name", { auth: { type: "query_param", parameterName: "token" } }],
    ["a download through curl", { requestProfile: "browser-navigation" }],
  ])("a feed may not declare a query key with %s", (_, change) => {
    const feed = {
      url,
      auth: { type: "query_param", parameterName: "token", secretName: "FEED_TEST_KEY" },
    };
    const accepts = Schema.is(StaticGtfsFeedSchema);
    expect(accepts(feed)).toBe(true);
    expect(accepts({ ...feed, ...change })).toBe(false);
  });

  it("keeps every feed key out of the manifests", () => {
    const urls = (value: unknown): string[] =>
      typeof value === "string"
        ? /^https?:\/\//u.test(value)
          ? [value]
          : []
        : value && typeof value === "object"
          ? Object.values(value).flatMap(urls)
          : [];
    // Only the agency is reported, so a failure never prints the key.
    const keyed = allProviders().flatMap(({ manifest }) =>
      urls(manifest).some((value) =>
        [...new URLSearchParams(value.split("?")[1] ?? "")].some(
          ([name, text]) => /key|token|secret/iu.test(name) && text !== "",
        ),
      )
        ? [manifest.id]
        : [],
    );
    expect(keyed).toEqual([]);
    // Loading every manifest is slow on a busy machine.
  }, 30_000);
});
