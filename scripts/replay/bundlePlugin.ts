/**
 * Build-time substitutions applied while bundling one source tree. Production
 * behaviour is untouched; each edit only adds a seam the harness needs:
 * an empty agency catalog, no server-only marker, a silent logger that reports
 * warnings, a way to forget the elected storage binding, and a counting
 * wrapper around the invocation budget.
 */
interface PluginBuild {
  onResolve(
    options: { filter: RegExp },
    callback: (args: { path: string }) => { path: string; namespace: string } | undefined,
  ): void;
  onLoad(
    options: { filter: RegExp; namespace?: string },
    callback: (args: {
      path: string;
    }) => Promise<{ contents: string; loader: string }> | { contents: string; loader: string },
  ): void;
}

export interface ReplayPlugin {
  name: string;
  setup(build: PluginBuild): void;
}

const LOGGER = `
export type LogLevel = "debug" | "info" | "warn" | "error" | "none";
const note = (level: string) => (message: string, ...data: unknown[]) =>
  (globalThis as { __replay?: { log?: (l: string, m: string, d: unknown[]) => void } }).__replay?.log?.(level, message, data);
export const logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: note("warn"),
  error: note("error"),
  getLevel: (): LogLevel => "none",
  setLevel: () => undefined,
};
`;

function patch(path: string, source: string, from: string, to: (match: string) => string): string {
  const at = source.indexOf(from);
  if (at < 0) {
    throw new Error(
      `Replay cannot hook ${path.replace(/^.*\/src\//, "src/")}: expected text is missing. ` +
        "This ref changed a seam the harness depends on; update scripts/replay/bundlePlugin.ts.",
    );
  }
  return source.slice(0, at) + to(from) + source.slice(at + from.length);
}

export function replayPlugin(readText: (path: string) => Promise<string>): ReplayPlugin {
  return {
    name: "replay",
    setup(build) {
      build.onResolve({ filter: /^server-only$/ }, () => ({
        path: "server-only",
        namespace: "replay",
      }));
      build.onLoad({ filter: /.*/, namespace: "replay" }, () => ({
        contents: "export {};",
        loader: "js",
      }));
      build.onLoad({ filter: /src\/agencies\/agencyCatalog\.ts$/ }, () => ({
        contents:
          "export const agencyCatalog: never[] = [];\nexport type AgencyDefinition = never;\n",
        loader: "ts",
      }));
      build.onLoad({ filter: /src\/infrastructure\/logging\/logger\.ts$/ }, () => ({
        contents: LOGGER,
        loader: "ts",
      }));
      build.onLoad(
        { filter: /src\/infrastructure\/storage\/RuntimeBindings\.ts$/ },
        async ({ path }) => {
          const source = await readText(path);
          const hooked = patch(
            path,
            source,
            "const resolvedBindings = new Map<string, Promise<D1DatabaseBinding>>();",
            (line) =>
              `${line}\nexport function __replayResetBindings(): void {\n  resolvedBindings.clear();\n}`,
          );
          return { contents: hooked, loader: "ts" };
        },
      );
      build.onLoad({ filter: /src\/infrastructure\/http\/InvocationIo\.ts$/ }, async ({ path }) => {
        const source = await readText(path);
        const renamed = patch(
          path,
          source,
          "export function createInvocationBudget(",
          () => "function createOriginalInvocationBudget(",
        );
        const wrapper = `
export function createInvocationBudget(limit = 50): InvocationBudget {
  const hooks = (globalThis as { __replay?: { queryBudget?: number; watchBudget?: (budget: InvocationBudget, limit: number, isQueryBudget: boolean) => InvocationBudget } }).__replay;
  const isQueryBudget = limit === 50;
  const effective = isQueryBudget && hooks?.queryBudget !== undefined ? hooks.queryBudget : limit;
  const budget = createOriginalInvocationBudget(effective);
  return hooks?.watchBudget ? hooks.watchBudget(budget, effective, isQueryBudget) : budget;
}
`;
        return { contents: renamed + wrapper, loader: "ts" };
      });
    },
  };
}
