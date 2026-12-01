import { parentPort } from "node:worker_threads";
import { generate } from "./generate";
import type { Measures } from "./metrics";
import type { Outcome } from "./model";
import "./profiles";
import { loadScenarioFiles } from "./scenarios";
import { Session } from "./session";
import { shrink } from "./shrink";

/** What the orchestrator sends: set up once, then chunks of sequences. */
export type WorkerRequest =
  | { type: "init"; bundles: Record<string, string>; warm: string[]; scenarioFiles: string[] }
  | {
      type: "chunk";
      profile: string;
      seed: number;
      indexes: number[];
      /** Main's outcomes for these indexes when cached, else main runs here. */
      base: (Outcome | null)[];
    }
  | { type: "shrink"; profile: string; seed: number; index: number; metric: string; key: string };

export type WorkerReply =
  | { type: "ready" }
  | {
      type: "chunk";
      profile: string;
      results: {
        index: number;
        measures?: Record<string, Measures>;
        flags: string[];
        base?: Outcome;
        error?: string;
      }[];
    }
  | { type: "shrunk"; metric: string; key: string; profile: string; index: number; trace: unknown };

let session: Session;

parentPort!.on("message", async (request: WorkerRequest) => {
  const reply = (message: WorkerReply) => parentPort!.postMessage(message);
  if (request.type === "init") {
    await loadScenarioFiles(request.scenarioFiles);
    session = await Session.create(request.bundles, request.warm);
    reply({ type: "ready" });
  } else if (request.type === "chunk") {
    const results: Extract<WorkerReply, { type: "chunk" }>["results"] = [];
    for (const [i, index] of request.indexes.entries()) {
      const seq = generate(request.profile, request.seed, index);
      const cached = request.base[i] ?? undefined;
      const compared = await session.compare(seq, cached ?? undefined);
      results.push({
        index,
        ...(compared.error ? { error: compared.error } : { measures: compared.measures }),
        flags: compared.measures ? Session.flags(compared.measures) : [],
        ...(cached ? {} : { base: compared.base }),
      });
    }
    reply({ type: "chunk", profile: request.profile, results });
  } else {
    const trace = await shrink(
      session,
      generate(request.profile, request.seed, request.index),
      request.metric,
      request.key,
    );
    reply({
      type: "shrunk",
      metric: request.metric,
      key: request.key,
      profile: request.profile,
      index: request.index,
      trace,
    });
  }
});
