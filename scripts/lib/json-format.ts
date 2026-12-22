const FORMAT_WIDTH = 100;

/**
 * JSON laid out as the repository formatter prints it: objects expanded, scalar
 * arrays on one line when they fit. The nightly runner cannot run the formatter.
 */
export function formatJsonLikeFormatter(
  value: unknown,
  indent = "",
  lead = indent.length,
  trailing = 0,
): string {
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    if (value.every((item) => item === null || typeof item !== "object")) {
      const line = `[${value.map((item) => JSON.stringify(item)).join(", ")}]`;
      if (lead + line.length + trailing <= FORMAT_WIDTH) return line;
    }
    const inner = `${indent}  `;
    const items = value.map(
      (item, index) =>
        inner +
        formatJsonLikeFormatter(item, inner, inner.length, index < value.length - 1 ? 1 : 0),
    );
    return `[\n${items.join(",\n")}\n${indent}]`;
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value).filter(([, item]) => item !== undefined);
    if (entries.length === 0) return "{}";
    const inner = `${indent}  `;
    const lines = entries.map(([key, item], index) => {
      const prefix = `${inner}${JSON.stringify(key)}: `;
      return (
        prefix +
        formatJsonLikeFormatter(item, inner, prefix.length, index < entries.length - 1 ? 1 : 0)
      );
    });
    return `{\n${lines.join(",\n")}\n${indent}}`;
  }
  return JSON.stringify(value);
}
