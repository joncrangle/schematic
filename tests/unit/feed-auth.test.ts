import { describe, expect, it, vi } from "vitest";

import type { FeedAuth } from "~/agencies/types";
import {
  applyDevFeedProxy,
  applyFeedAuth,
  applyFeedFormat,
  redactFeedUrl,
} from "~/infrastructure/realtime/feedAuth";

describe("applyFeedAuth", () => {
  it("does not resolve a secret whose name is outside the feed namespace", () => {
    const getSecret = vi.fn(() => "vapid-private-value");
    const result = applyFeedAuth(
      "https://api.example.com/feed",
      {
        type: "header",
        headerName: "X-API-Key",
        secretName: "VAPID_PRIVATE_KEY",
      },
      { getSecret },
    );

    expect(getSecret).not.toHaveBeenCalled();
    expect(new Headers(result.init.headers).has("X-API-Key")).toBe(false);
  });
});

describe("applyFeedFormat", () => {
  it.each([
    ["protobuf", "application/x-protobuf, application/octet-stream;q=0.9, */*;q=0.8"],
    ["json", "application/json"],
  ] as const)("requests the %s media type", (format, expected) => {
    const init = applyFeedFormat(format, { headers: { "X-Test": "preserved" } });
    const headers = new Headers(init.headers);

    expect(headers.get("Accept")).toBe(expected);
    expect(headers.get("X-Test")).toBe("preserved");
  });

  it("overrides the protobuf default with application/octet-stream", () => {
    const init = applyFeedFormat("protobuf", {
      init: { headers: { "X-Test": "preserved" } },
      accept: "application/octet-stream",
    });
    const headers = new Headers(init.headers);

    expect(headers.get("Accept")).toBe("application/octet-stream");
    expect(headers.get("X-Test")).toBe("preserved");
  });
});

describe("applyDevFeedProxy", () => {
  it("leaves the upstream URL unchanged without a complete proxy context", () => {
    const url = "https://api.example.com/feed";
    expect(applyDevFeedProxy(url, "/__dev/upstream/example", undefined)).toBe(url);
    expect(applyDevFeedProxy(url, undefined, "http://localhost:3000")).toBe(url);
  });
});

describe("redactFeedUrl", () => {
  it("removes URL credentials and a manifest-defined query secret", () => {
    expect(
      redactFeedUrl("https://user:password@api.example.test/feed?credential=secret&page=2", {
        type: "query_param",
        parameterName: "credential",
        secretName: "FEED_SECRET",
      }),
    ).toBe("https://api.example.test/feed?credential=%5Bredacted%5D&page=2");
  });

  it("removes credential values from diagnostic URLs", () => {
    expect(redactFeedUrl("https://api.example.test/feed?key=secret&format=proto")).toBe(
      "https://api.example.test/feed?key=%5Bredacted%5D&format=proto",
    );
  });
});

it("signs a UTC minute with private feed secrets and redacts both query credentials", async () => {
  const { applyFeedAuthRequest } = await import("~/infrastructure/realtime/feedAuth");
  const auth: FeedAuth = {
    type: "custom",
    scheme: "sha256-minute",
    keySecretName: "FEED_PUBLIC_KEY",
    secretName: "FEED_SIGNING_SECRET",
    keyParameter: "key",
    signatureParameter: "hash",
  };
  const request = await applyFeedAuthRequest("https://example.test/feed?file=trip", auth, {
    now: () => Date.parse("2026-11-10T14:01:59Z"),
    getSecret: (n) => (n === "FEED_PUBLIC_KEY" ? "fictional-key" : "fictional-secret"),
  });
  const params = new URL(request.url).searchParams;
  expect(params.get("key")).toBe("fictional-key");
  expect(params.get("hash")).toBe(
    "E031B201A7A877788CE062FD7333074A54B5CC61448ABB7825DD5671ADDBF2D5",
  );
  expect(redactFeedUrl(request.url, auth)).not.toContain(params.get("hash")!);
  await expect(
    applyFeedAuthRequest("https://example.test/feed", auth, { getSecret: () => undefined }),
  ).rejects.toThrow("Missing signed feed credentials");
});

it("drops the request URL a runtime attaches to its network error", async () => {
  const { redactFeedCause } = await import("~/infrastructure/realtime/feedAuth");
  const auth: FeedAuth = { type: "query_param", parameterName: "code", secretName: "FEED_CODE" };
  const url = "https://example.test/feed?code=sample-code";
  const cause = redactFeedCause(
    Object.assign(new TypeError(`Unable to connect to ${url}`), { code: "ENOTFOUND", path: url }),
    auth,
  );
  expect(cause).toMatchObject({ name: "TypeError", code: "ENOTFOUND" });
  expect(cause).not.toHaveProperty("path");
  expect(String(cause)).not.toContain("sample-code");
});
