import { describe, it, expect, vi } from "vitest";

import {
  createLocationLadder,
  graceRemainingSeconds,
  UNDERGROUND_TOLERANCE_MS,
  STORAGE_KEY_COORDS,
  STORAGE_KEY_GRANTED,
  type LocationLadder,
} from "../../src/domain/location/locationLadder";
import { SPOOF_STORAGE_KEY } from "../../src/lib/location-source";

/**
 * Ladder core table tests: the tiered precedence engine
 * (dev-spoof > gps > coarse-ip > default) with injected clock, position
 * requester and storage — no Solid, no browser.
 */

const NOW = 1_800_000_000_000;

const GPS_FIX = {
  latitude: 43.6532,
  longitude: -79.3832,
  accuracy: 15,
  timestamp: NOW - 30_000,
};

const SPOOF = { latitude: 44.1, longitude: -80.2, accuracyMeters: 5 };

const COARSE = {
  latitude: 43.7,
  longitude: -79.4,
  accuracyMeters: 1_500,
  city: "Toronto",
  source: "cloudflare",
} as const;

function memoryStorage(throwOnWrite = false) {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (throwOnWrite) throw new Error("quota");
      map.set(key, value);
    },
    removeItem: (key: string) => {
      if (throwOnWrite) throw new Error("quota");
      map.delete(key);
    },
    peek: (key: string) => map.get(key) ?? null,
  };
}

type Harness = {
  ladder: LocationLadder;
  storage: ReturnType<typeof memoryStorage>;
  requestPosition: ReturnType<typeof vi.fn> | null;
  succeedGps: (overrides?: Partial<typeof GPS_FIX>) => void;
  failGps: (code: 1 | 2 | 3, message?: string) => void;
};

function makeLadder(overrides?: {
  now?: () => number;
  spoofGateActive?: boolean;
  storage?: ReturnType<typeof memoryStorage> | null;
  requestPosition?: ReturnType<typeof vi.fn> | null;
  isTrustedOrigin?: () => boolean;
  permissions?: {
    query: (desc: {
      name: PermissionName | string;
    }) => Promise<{ state: PermissionState | string }>;
  } | null;
}): Harness {
  const storage = overrides?.storage ?? memoryStorage();
  let clock = overrides?.now ?? (() => NOW);
  const requestPosition: ReturnType<typeof vi.fn> | null =
    overrides?.requestPosition === null ? null : (overrides?.requestPosition ?? vi.fn());

  const ladder = createLocationLadder({
    now: () => clock(),
    requestPosition: requestPosition as Parameters<
      typeof createLocationLadder
    >[0]["requestPosition"],
    storage,
    spoofGateActive: overrides?.spoofGateActive ?? true,
    isTrustedOrigin: overrides?.isTrustedOrigin ?? (() => true),
    permissions: overrides?.permissions ?? null,
  });

  const succeedGps = (fixOverrides?: Partial<typeof GPS_FIX>) => {
    const call = requestPosition?.mock.calls.at(-1);
    const onSuccess = call?.[0] as (position: unknown) => void;
    onSuccess({
      coords: {
        latitude: fixOverrides?.latitude ?? GPS_FIX.latitude,
        longitude: fixOverrides?.longitude ?? GPS_FIX.longitude,
        accuracy: fixOverrides?.accuracy ?? GPS_FIX.accuracy,
      },
      timestamp: fixOverrides?.timestamp ?? GPS_FIX.timestamp,
    });
  };

  const failGps = (code: 1 | 2 | 3, message?: string) => {
    const call = requestPosition?.mock.calls.at(-1);
    const onError = call?.[1] as (error: unknown) => void;
    onError({
      code,
      PERMISSION_DENIED: 1,
      POSITION_UNAVAILABLE: 2,
      TIMEOUT: 3,
      message: message ?? "",
    });
  };

  return { ladder, storage, requestPosition, succeedGps, failGps };
}

/** Lands a fresh GPS fix directly through the ladder's request pipeline. */
async function grantGps(harness: Harness): Promise<void> {
  harness.ladder.request();
  await Promise.resolve();
  harness.succeedGps();
}

describe("locationLadder — tier precedence", () => {
  it("falls back to the coarse-ip tier when the gps fix has expired", async () => {
    let clock = NOW;
    const harness = makeLadder({ now: () => clock });
    await grantGps(harness);
    await harness.ladder.seedCoarse(async () => ({ ...COARSE }));
    clock += UNDERGROUND_TOLERANCE_MS + 60_000;

    const { fix, source } = harness.ladder.effectiveFix();
    expect(source).toBe("coarse-ip");
    expect(fix?.latitude).toBe(COARSE.latitude);
    expect(fix?.accuracy).toBe(COARSE.accuracyMeters);
  });

  it("without any real feed the ungated spoof reads source default", () => {
    const harness = makeLadder({ spoofGateActive: false });
    harness.ladder.applySpoof(SPOOF);

    expect(harness.ladder.effectiveFix().source).toBe("default");
  });
});

describe("locationLadder — stale-hold tolerance", () => {
  it("marks a stale fix expired once the tolerance lapses", async () => {
    let clock = NOW;
    const harness = makeLadder({ now: () => clock });
    harness.ladder.request();
    await Promise.resolve();
    harness.failGps(2);
    await grantGps(harness);

    clock += UNDERGROUND_TOLERANCE_MS + 6_000;
    harness.ladder.checkExpiry();
    expect(harness.ladder.status()).toBe("expired");
  });
});

describe("locationLadder — request lifecycle", () => {
  it("transitions to prompting before a non-silent request without a cached fix, then granted on success", async () => {
    const harness = makeLadder();
    harness.ladder.request();

    expect(harness.ladder.status()).toBe("prompting");

    await Promise.resolve();
    harness.succeedGps();
    expect(harness.ladder.status()).toBe("granted");
    expect(harness.ladder.effectiveFix().fix?.latitude).toBe(GPS_FIX.latitude);
  });

  it("persists the granted flag and coordinates on success", async () => {
    const harness = makeLadder();
    await grantGps(harness);

    expect(JSON.parse(harness.storage.peek(STORAGE_KEY_GRANTED) as string)).toBe(true);
    const stored = JSON.parse(harness.storage.peek(STORAGE_KEY_COORDS) as string);
    expect(stored.latitude).toBe(GPS_FIX.latitude);
    expect(stored.timestamp).toBe(NOW - 30_000);
  });

  it("stays off the prompting transition for silent requests", () => {
    const harness = makeLadder();
    harness.ladder.request(true);

    expect(harness.ladder.status()).toBe("idle");
  });

  it("keeps serving a cached fix as stale when a later request fails without denying permission", async () => {
    let clock = NOW;
    const harness = makeLadder({ now: () => clock });
    await grantGps(harness);

    harness.ladder.request();
    clock += 10_000;
    harness.failGps(3, "timed out");

    expect(harness.ladder.status()).toBe("stale");
    expect(harness.ladder.effectiveFix().fix?.latitude).toBe(GPS_FIX.latitude);
  });

  it("clears persisted location state on permission denial", async () => {
    const harness = makeLadder();
    await grantGps(harness);

    harness.ladder.request();
    await Promise.resolve();
    harness.failGps(1);

    expect(harness.storage.peek(STORAGE_KEY_GRANTED)).toBeNull();
    expect(harness.storage.peek(STORAGE_KEY_COORDS)).toBeNull();
  });

  it("explains an insecure-origin denial with the HTTP-specific copy", async () => {
    const harness = makeLadder({ isTrustedOrigin: () => false });
    harness.ladder.request();
    await Promise.resolve();
    harness.failGps(1);

    expect(harness.ladder.errorMessage()).toContain("HTTP");
  });
});

describe("locationLadder — priming lifecycle", () => {
  it("moves idle to priming and back, and refuses transitions elsewhere", () => {
    const harness = makeLadder();
    harness.ladder.cancelPriming();
    expect(harness.ladder.status()).toBe("idle");

    harness.ladder.startPriming();
    expect(harness.ladder.status()).toBe("priming");

    harness.ladder.startPriming();
    expect(harness.ladder.status()).toBe("priming");

    harness.ladder.cancelPriming();
    expect(harness.ladder.status()).toBe("idle");
  });

  it("does not leave priming just because a request starts", async () => {
    const harness = makeLadder();
    harness.ladder.startPriming();
    expect(harness.ladder.status()).toBe("priming");

    harness.ladder.request();
    await Promise.resolve();
    expect(harness.ladder.status()).toBe("priming");
  });
});

describe("locationLadder — coarse seeding", () => {
  it("records a local-address result with the offending ip", async () => {
    const harness = makeLadder();
    await harness.ladder.seedCoarse(async () => ({ unavailable: "local-address", ip: "::1" }));

    expect(harness.ladder.coarseSeedState()).toEqual({ status: "local-address", ip: "::1" });
    expect(harness.ladder.effectiveFix().fix).toBeNull();
  });
});

describe("locationLadder — spoof persistence", () => {
  it("restores a persisted spoof with its original appliedAt", () => {
    const harness = makeLadder();
    harness.storage.setItem(
      SPOOF_STORAGE_KEY,
      JSON.stringify({ ...SPOOF, appliedAt: NOW - 5_000 }),
    );

    harness.ladder.restorePersistedSpoof();

    expect(harness.ladder.effectiveFix().fix?.timestamp).toBe(NOW - 5_000);
  });

  it("never clobbers a spoof that was applied before restoration ran", () => {
    const harness = makeLadder();
    harness.ladder.applySpoof({ ...SPOOF, latitude: 45 });
    harness.storage.setItem(
      SPOOF_STORAGE_KEY,
      JSON.stringify({ ...SPOOF, appliedAt: NOW - 5_000 }),
    );

    harness.ladder.restorePersistedSpoof();

    expect(harness.ladder.effectiveFix().fix?.latitude).toBe(45);
  });

  it("persists the pin with its appliedAt and removes it on clear", () => {
    const harness = makeLadder();
    harness.ladder.applySpoof(SPOOF);
    expect(JSON.parse(harness.storage.peek(SPOOF_STORAGE_KEY) as string)).toMatchObject({
      latitude: SPOOF.latitude,
      appliedAt: NOW,
    });

    harness.ladder.clearSpoof();
    expect(harness.storage.peek(SPOOF_STORAGE_KEY)).toBeNull();
    expect(harness.ladder.effectiveFix().source).toBe("default");
  });

  it("does not persist spoofs in gated-off builds but keeps the live pin", () => {
    const harness = makeLadder({ spoofGateActive: false });
    harness.ladder.applySpoof(SPOOF);

    expect(harness.storage.peek(SPOOF_STORAGE_KEY)).toBeNull();
    expect(harness.ladder.effectiveFix().fix?.latitude).toBe(SPOOF.latitude);

    harness.ladder.clearSpoof();
    expect(harness.ladder.effectiveFix().fix).toBeNull();
  });
});

describe("graceRemainingSeconds", () => {
  it("counts down the remaining underground grace and clamps at zero", () => {
    expect(graceRemainingSeconds(null, NOW)).toBe(Math.ceil(UNDERGROUND_TOLERANCE_MS / 1000));

    const fix = { ...GPS_FIX, timestamp: NOW - 60_000 };
    expect(graceRemainingSeconds(fix, NOW)).toBe(120);
    expect(graceRemainingSeconds(fix, NOW + UNDERGROUND_TOLERANCE_MS)).toBe(0);
  });
});

describe("locationLadder — browser permissions integration & race conditions", () => {
  it("triggers silent GPS request when permissions.query returns granted on init", async () => {
    const permissions = {
      query: vi.fn(async () => ({ state: "granted" as PermissionState })),
    };
    const harness = makeLadder({ permissions });

    await Promise.resolve();

    expect(permissions.query).toHaveBeenCalledWith({ name: "geolocation" });
    expect(harness.requestPosition).toHaveBeenCalled();

    harness.succeedGps();
    expect(harness.ladder.status()).toBe("granted");
    expect(harness.ladder.effectiveFix().source).toBe("gps");
  });

  it.each(["denied"])("ignores a pending GPS result after location is %s", (transition) => {
    const harness = makeLadder();
    harness.ladder.request();
    if (transition === "clear") harness.ladder.clearLocation();
    else harness.ladder.markPermissionDenied();
    harness.succeedGps();
    expect(harness.ladder.status()).toBe(transition === "clear" ? "idle" : "denied");
    expect(harness.ladder.effectiveFix()).toEqual({ fix: null, source: "default" });
    expect(harness.storage.peek(STORAGE_KEY_COORDS)).toBeNull();
  });
});

describe("locationLadder — dispose", () => {
  it("dispose() clears subscribers and ignores subsequent notifications", () => {
    const harness = makeLadder();
    const listener = vi.fn();
    harness.ladder.subscribe(listener);

    harness.ladder.dispose();
    harness.ladder.applySpoof(SPOOF);

    expect(listener).not.toHaveBeenCalled();
  });
});
