import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

const generatedDir = join(process.cwd(), "src/generated");

// The seed writes these with JSON.stringify, so a committed copy in any other format is rewritten on every seed.
it.each(readdirSync(generatedDir).filter((name) => name.endsWith(".json")))(
  "%s matches the format its generator writes",
  (name) => {
    const text = readFileSync(join(generatedDir, name), "utf8");
    expect(text).toBe(JSON.stringify(JSON.parse(text), null, 2) + "\n");
  },
);
