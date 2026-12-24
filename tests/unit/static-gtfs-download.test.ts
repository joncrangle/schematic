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
});
