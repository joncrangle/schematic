import type { Plugin } from "vite";

export const stripJsonComments = (code: string): string =>
  code
    .replace(/\\"|"(?:\\"|[^"])*"|(\/\/.*|\/\*[\s\S]*?\*\/)/g, (match, comment) =>
      comment ? "" : match,
    )
    .trim();

/** Vite plugin for the repository's comment-bearing JSON configuration files. */
export function jsoncPlugin(): Plugin {
  return {
    name: "vite-plugin-jsonc",
    transform(code: string, id: string) {
      if (!id.endsWith(".jsonc")) return;

      return {
        code: `export default ${stripJsonComments(code)};`,
        map: null,
      };
    },
  };
}
