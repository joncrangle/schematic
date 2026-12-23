import { describe, expect, it, vi } from "vitest";
import { requireCompiledServer } from "../../scripts/lib/server-bootstrap";

describe("self-hosted server bootstrap", () => {
  it("fails when the compiled entry has no scheduler hook", () => {
    expect(() => requireCompiledServer({ default: { fetch: vi.fn() } })).toThrow(
      "missing initSchedulers()",
    );
  });
});
