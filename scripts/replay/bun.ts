/** The few Bun APIs the harness uses, typed locally like the repo's other scripts. */
export interface BunBuildResult {
  readonly success: boolean;
  readonly logs: readonly unknown[];
}

export interface BunApi {
  build(options: {
    entrypoints: string[];
    outdir: string;
    naming: string;
    target: "bun";
    plugins: unknown[];
    sourcemap?: "none";
  }): Promise<BunBuildResult>;
  file(path: string): { text(): Promise<string> };
}

export const bun = (globalThis as unknown as { Bun: BunApi }).Bun;
