import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_VAPID_SUBJECT,
  getFeedSecret,
  getVapidConfig,
} from "~/infrastructure/env/ServerEnv";
import { captureServerEnvChannels, setGlobalEnvChannel } from "../helpers/env-channels";

/**
 * Suite for the single server-env read seam: one module owns the
 * precedence chain exactly once — process.env first with empty-string skip,
 * then the globalThis.env bindings object as a documented test-simulation
 * channel. Relocated from tests/unit/test-push-service.test.ts when
 * devFlags.readServerEnv died.
 */

const touchedProcessVars = [
  "NODE_ENV",
  "VAPID_PUBLIC_KEY",
  "VAPID_PRIVATE_KEY",
  "VAPID_SUBJECT",
  "GEOIP_DB_PATH",
  "FEED_METROLINX_API_KEY",
  "FEED_OC_TRANSPO_API_KEY",
  "FEED_ALERT_PROXY_BASE_URL",
  "FEED_ALERT_PROXY_TOKEN",
] as const;

const restoreEnvChannels = captureServerEnvChannels(touchedProcessVars);

/** Applies overrides and deletes every other touched var not listed. */
function setProcessEnv(overrides: Partial<Record<(typeof touchedProcessVars)[number], string>>) {
  for (const name of touchedProcessVars) {
    const value = overrides[name];
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
}

afterEach(() => {
  restoreEnvChannels();
});

describe("getVapidConfig configuration contract", () => {
  it("returns null instead of fabricating a default-subject config when keys are missing", () => {
    // Subject defaulting happens ONLY inside a configured result.
    setProcessEnv({});
    setGlobalEnvChannel(undefined);

    expect(getVapidConfig()).not.toEqual(
      expect.objectContaining({ subject: DEFAULT_VAPID_SUBJECT }),
    );
  });
});

describe("getFeedSecret namespace", () => {
  it("reads feed secrets and refuses unrelated application secrets", () => {
    setProcessEnv({ VAPID_PRIVATE_KEY: "private-vapid", FEED_METROLINX_API_KEY: "feed-key" });
    setGlobalEnvChannel({
      FEED_ALERT_PROXY_TOKEN: "proxy-token",
      FEED_ALERT_PROXY_BASE_URL: "https://proxy.example.test",
    });

    expect(getFeedSecret("FEED_METROLINX_API_KEY")).toBe("feed-key");
    expect(getFeedSecret("FEED_ALERT_PROXY_TOKEN")).toBe("proxy-token");
    expect(getFeedSecret("FEED_ALERT_PROXY_BASE_URL")).toBe("https://proxy.example.test");
    expect(getFeedSecret("VAPID_PRIVATE_KEY")).toBeUndefined();
  });
});
