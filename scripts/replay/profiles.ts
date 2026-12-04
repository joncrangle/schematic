import { defineProfile } from "./generate";

/**
 * The standard profiles. Each is a few trait overrides on the shared generator,
 * so a new one is a few lines; see README.md for hand-written scenarios.
 */
defineProfile("clean", { description: "Nothing fails: complete reads, every send accepted." });

defineProfile("refused", {
  description: "Push services answer 503 for 3% of rider-minutes.",
  traits: { refuse: 0.03 },
});

defineProfile("rate-limited", {
  description: "Push services answer 429, half of them with Retry-After.",
  traits: { rateLimit: 0.025, retryAfterShare: 0.5 },
});

defineProfile("unanswered", {
  description: "A quarter of riders' endpoints never answer: each send waits out its 10 s timeout.",
  traits: { unanswered: 0.25, riders: [6, 14] },
});

defineProfile("partial", {
  description: "Partial reads and partial reads of sources that declare partial coverage.",
  traits: { partial: 0.06, coveragePartial: 0.04 },
});

defineProfile("empty-source", {
  description:
    "A standing-alert feed reads empty for stretches beside a source read in full; sends sometimes refused.",
  traits: {
    emptySource: 0.12,
    refuse: 0.01,
    retarget: 0.2,
    station: 0.15,
    followStation: 0.2,
    network: 0.1,
  },
});

defineProfile("budget", {
  description:
    "Workers runs limited to 8-49 queries, and to the production 50; some crowded sequences.",
  traits: { budget: "mixed", crowd: { chance: 0.1, riders: [30, 60] }, agencies: [1, 2] },
});

defineProfile("language", {
  description: "Riders switch language mid-sequence; half start in French.",
  traits: { languageSwitch: 0.4, french: 0.5 },
});

defineProfile("multi-agency", {
  description: "Two or three agencies share one run's query budget.",
  traits: { agencies: [2, 3], budget: "mixed", riders: [6, 14] },
});

defineProfile("overlap", {
  description:
    "Runs outlast the minute: slow feeds and unanswered sends, both crons at quarter hours, in one isolate or two.",
  traits: {
    overlap: true,
    unanswered: 0.3,
    riders: [8, 20],
    agencies: [1, 3],
    separateIsolates: 0.5,
    liveMinutes: [40, 80],
    budget: "mixed",
  },
});

defineProfile("self-hosted", {
  description: "One process, no lease and no query budget; sends sometimes refused.",
  traits: { hosting: "self-hosted", agencies: [1, 2], refuse: 0.02 },
});

defineProfile("retarget", {
  description: "Notices re-sent under another route or line, with or without a new ID.",
  traits: { retarget: 0.6, churn: 0.3 },
});

defineProfile("stations", {
  description: "Station favourites and station notices, including routes mapped to lines.",
  traits: { station: 0.4, followStation: 0.5, retarget: 0.15 },
});

defineProfile("title-dated", {
  description: "Several copies of one notice, each with a date in its title.",
  traits: { titleDated: 0.5 },
});

defineProfile("network", {
  description: "Network-wide notices, which reach every line, route and station.",
  traits: { network: 0.4 },
});

defineProfile("mixed", {
  description: "Every trait at a moderate rate, on either host, up to three agencies.",
  traits: {
    hosting: "either",
    agencies: [1, 3],
    refuse: 0.02,
    rateLimit: 0.01,
    unanswered: 0.1,
    partial: 0.03,
    coveragePartial: 0.02,
    budget: "mixed",
    languageSwitch: 0.2,
    retarget: 0.2,
    station: 0.2,
    network: 0.1,
    followStation: 0.25,
    titleDated: 0.15,
    separateIsolates: 0.3,
    crowd: { chance: 0.05, riders: [30, 60] },
  },
});

/** The profiles `--profile all` runs, in report order. */
export const STANDARD_PROFILES = [
  "clean",
  "refused",
  "rate-limited",
  "unanswered",
  "partial",
  "empty-source",
  "budget",
  "language",
  "multi-agency",
  "overlap",
  "self-hosted",
  "retarget",
  "stations",
  "title-dated",
  "network",
  "mixed",
] as const;
