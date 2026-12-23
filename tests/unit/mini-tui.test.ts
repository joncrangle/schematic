import { describe, expect, it, vi } from "vitest";
import { stripVTControlCharacters } from "node:util";
import {
  buildMultiSelectLines,
  buildSingleSelectLines,
  clipLine,
  promptMultiSelect,
  PromptCancelledError,
  formatSelectionSummary,
  multiSelectActionForKey,
  reduceMultiSelect,
  resolveWindow,
  visibleMultiSelectRows,
  type MultiSelectState,
  type SelectOption,
} from "../../scripts/lib/mini-tui";

const onAgencies = ["Alpha", "Bravo", "Charlie", "Delta", "Echo", "Foxtrot", "Golf", "Hotel"];
const natAgencies = ["India", "Juliet", "Kilo", "Lima"];

const options: SelectOption[] = [
  { id: "all", label: "All agencies", checked: true },
  { id: "group:ca/on", label: "CA — ON", isHeader: true, group: "ca/on" },
  ...onAgencies.map((label): SelectOption => ({
    id: label.toLowerCase(),
    label,
    group: "ca/on",
    indent: 1,
    checked: true,
  })),
  { id: "group:ca/nat", label: "CA — NAT", isHeader: true, group: "ca/nat" },
  ...natAgencies.map((label): SelectOption => ({
    id: label.toLowerCase(),
    label,
    group: "ca/nat",
    indent: 1,
    checked: true,
  })),
];

const allIds = [...onAgencies, ...natAgencies].map((label) => label.toLowerCase());

function makeState(overrides: Partial<MultiSelectState> = {}): MultiSelectState {
  return {
    cursor: 0,
    selected: new Set(allIds),
    filter: "",
    filterEditing: false,
    collapsed: new Set(),
    ...overrides,
  };
}

function plain(lines: readonly string[]): string {
  return stripVTControlCharacters(lines.join("\n"));
}

describe("clipLine", () => {
  it.each([
    ["e\u0301x", 1, "…"],
    ["👩‍💻abcd", 4, "👩‍💻a…"],
  ])("clips %s to %i cells without breaking graphemes", (text, columns, expected) => {
    expect(stripVTControlCharacters(clipLine(text, columns))).toBe(expected);
  });
});

describe("resolveWindow", () => {
  it("keeps cursor 0 visible within a 40-row list and 10-row budget", () => {
    const cursor = 0;

    const budget = 10;

    const slice = resolveWindow(cursor, 40, budget);
    const overhead = (slice.moreAbove > 0 ? 1 : 0) + (slice.moreBelow > 0 ? 1 : 0);
    expect(slice.end - slice.start + overhead).toBeLessThanOrEqual(budget);
    expect(cursor).toBeGreaterThanOrEqual(slice.start);
    expect(cursor).toBeLessThan(slice.end);
  });
});

describe("buildMultiSelectLines", () => {
  it("fits even a 3-row pane", () => {
    const rows = 3;

    const lines = buildMultiSelectLines("Pick agencies", options, makeState({ cursor: 5 }), {
      rows,
      columns: 80,
    });
    expect(lines.length).toBeLessThanOrEqual(rows);
    expect(plain(lines)).toContain("Delta");
  });

  it("keeps the select-all label readable in a narrow pane", () => {
    const lines = buildMultiSelectLines("Pick agencies", options, makeState(), {
      rows: 20,
      columns: 30,
    });
    expect(plain(lines)).toContain("All agencies (12/12)");
  });

  it("hides the collapsed marker while a filter reveals that region", () => {
    const lines = buildMultiSelectLines(
      "Pick agencies",
      options,
      makeState({ collapsed: new Set(["ca/on"]), filter: "alpha" }),
      { rows: 20, columns: 100 },
    );
    const text = plain(lines);
    expect(text).not.toContain("▸");
    expect(text).toContain("Alpha");
  });
});

describe("visibleMultiSelectRows", () => {
  it("keeps only matching members and their group header", () => {
    const rows = visibleMultiSelectRows(options, makeState({ filter: "hotel" }));
    expect(rows.map((row) => String(row.id))).toEqual(["all", "group:ca/on", "hotel"]);
  });
});

describe("reduceMultiSelect", () => {
  it("toggles the first agency when Tab follows opening the filter", () => {
    const open = multiSelectActionForKey("/", { name: "/" }, false);
    if (!open) throw new Error("Expected open-filter action");
    const opened = reduceMultiSelect(options, makeState(), open);
    if (opened.kind !== "state") throw new Error("Expected state");
    const tab = multiSelectActionForKey("\t", { name: "tab" }, opened.state.filterEditing);
    if (!tab) throw new Error("Expected toggle action");
    const toggled = reduceMultiSelect(options, opened.state, tab);
    if (toggled.kind !== "state") throw new Error("Expected state");
    expect([...toggled.state.selected]).toEqual(allIds.filter((id) => id !== "alpha"));
  });

  it("toggles only the filtered rows for toggle-all", () => {
    const outcome = reduceMultiSelect(options, makeState({ filter: "alpha" }), {
      type: "toggle-all",
    });
    expect(outcome.kind).toBe("state");
    if (outcome.kind !== "state") return;
    expect([...outcome.state.selected]).toEqual(allIds.filter((id) => id !== "alpha"));
  });

  it("collapses the group that owns the cursor row", () => {
    const rows = visibleMultiSelectRows(options, makeState());
    const memberIndex = rows.findIndex((row) => String(row.id) === "bravo");
    const outcome = reduceMultiSelect(options, makeState({ cursor: memberIndex }), {
      type: "collapse",
    });
    expect(outcome.kind).toBe("state");
    if (outcome.kind !== "state") return;
    expect([...outcome.state.collapsed]).toEqual(["ca/on"]);
    expect(visibleMultiSelectRows(options, outcome.state)[outcome.state.cursor].id).toBe(
      "group:ca/on",
    );
    const expanded = reduceMultiSelect(options, outcome.state, { type: "expand" });
    expect(expanded.kind).toBe("state");
    if (expanded.kind !== "state") throw new Error("Expected expanded state");
    expect(expanded.state.collapsed.size).toBe(0);
  });
});

describe("multiSelectActionForKey", () => {
  it("only starts filtering after slash, not on a bare letter", () => {
    expect(multiSelectActionForKey("t", { name: "t" }, false)).toBeNull();
    expect(multiSelectActionForKey("t", { name: "t" }, true)).toEqual({
      type: "filter-text",
      text: "t",
    });
  });

  it("collapses and expands with bracket keys as well as arrows", () => {
    expect(multiSelectActionForKey("[", { name: "[" }, false)).toEqual({ type: "collapse" });
    expect(multiSelectActionForKey("]", { name: "]" }, false)).toEqual({ type: "expand" });
    expect(multiSelectActionForKey("\x1b[D", { name: "left" }, false)).toEqual({
      type: "collapse",
    });
    expect(multiSelectActionForKey("\x1b[C", { name: "right" }, false)).toEqual({
      type: "expand",
    });
  });
});

describe("formatSelectionSummary", () => {
  it("collapses a partial selection into counts and grouped totals", () => {
    const lines = formatSelectionSummary(
      "Pick agencies",
      options,
      ["alpha", "hotel"],
      "agency",
      "agencies",
    );
    const text = plain(lines);
    expect(text).toContain("2 of 12 agencies");
    expect(text).toContain("CA — ON 2/8");
    expect(text).toContain("CA — NAT 0/4");
    expect(text).toContain("alpha, hotel");
  });

  it("names the full selection without listing every agency", () => {
    const text = plain(
      formatSelectionSummary("Pick agencies", options, allIds, "agency", "agencies"),
    );
    expect(text).toContain("all 12 agencies");
    expect(text).not.toContain("alpha, bravo");
  });
});

describe("buildSingleSelectLines", () => {
  it("keeps the focused choice in a 2-row pane", () => {
    const rows = 2;

    const lines = buildSingleSelectLines("Pick target", options, 5, { rows, columns: 30 });
    expect(lines.length).toBeLessThanOrEqual(rows);
    expect(plain(lines)).toContain("Delta");
  });
});

describe("prompt terminal lifecycle", () => {
  it.each(["accept", "cancel"])("restores the terminal after resize and %s", async (outcome) => {
    const properties = [
      [process.stdin, "isTTY", true],
      [process.stdin, "setRawMode", vi.fn()],
      [process.stdout, "isTTY", true],
      [process.stdout, "rows", 24],
      [process.stdout, "columns", 80],
    ] as const;
    const descriptors = properties.map(([object, key]) =>
      Object.getOwnPropertyDescriptor(object, key),
    );
    const output: string[] = [];
    const rawMode = properties[1][2];
    const wasRaw = process.stdin.isRaw ?? false;
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    const write = vi
      .spyOn(process.stdout, "write")
      .mockImplementation((chunk: unknown, callback?: unknown) => {
        output.push(String(chunk));
        if (typeof callback === "function") callback();
        return true;
      });
    const resume = vi.spyOn(process.stdin, "resume").mockReturnValue(process.stdin);
    const pause = vi.spyOn(process.stdin, "pause").mockReturnValue(process.stdin);
    const listeners = process.stdout.listenerCount("resize");
    try {
      for (const [object, key, value] of properties) {
        Object.defineProperty(object, key, { configurable: true, value });
      }
      const pending = promptMultiSelect("Pick agencies", options);
      const settled = pending.then(
        (ids) => ids,
        (error: unknown) => error,
      );
      Object.defineProperty(process.stdout, "rows", { configurable: true, value: 3 });
      Object.defineProperty(process.stdout, "columns", { configurable: true, value: 20 });
      process.stdout.emit("resize");
      const frame = output.at(-1)?.split("\x1B[H\x1B[2J")[1];
      expect(frame?.split("\r\n").length).toBeLessThanOrEqual(3);
      const signal = outcome.startsWith("SIG");
      if (signal) process.emit(outcome, outcome);
      else
        process.stdin.emit("keypress", outcome === "accept" ? "\r" : "\x03", {
          name: outcome === "accept" ? "return" : "c",
          ctrl: outcome === "cancel",
        });
      const result = signal ? null : await settled;
      expect(result instanceof Error ? result.constructor : result).toEqual(
        signal ? null : outcome === "accept" ? allIds : PromptCancelledError,
      );
      expect(kill.mock.calls).toEqual(signal ? [[process.pid, outcome]] : []);
      expect(rawMode.mock.calls).toEqual([[true], [wasRaw]]);
      expect(output.join("")).toContain("\x1B[?1049h");
      expect(output.join("")).toContain("\x1B[?25h\x1B[?1049l");
      expect(process.stdout.listenerCount("resize")).toBe(listeners);
    } finally {
      kill.mockRestore();
      write.mockRestore();
      resume.mockRestore();
      pause.mockRestore();
      properties.forEach(([object, key], index) => {
        const descriptor = descriptors[index];
        if (descriptor) Object.defineProperty(object, key, descriptor);
        else Reflect.deleteProperty(object, key);
      });
    }
  });
});
