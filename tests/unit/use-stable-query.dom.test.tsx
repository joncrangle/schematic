// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, waitFor } from "@solidjs/testing-library";
import { createSignal, flush } from "solid-js";
import { useStableQuery } from "~/hooks/useStableQuery";
import { queryClient } from "~/lib/queryClient";

afterEach(() => {
  cleanup();
  queryClient.clear();
});

it("keeps settled list identity across equivalent inputs and identical refetches", async () => {
  const [revision, setRevision] = createSignal(0);
  const fetchItems = vi.fn(async () => [{ id: "stop", label: "Example stop" }]);
  let result!: ReturnType<typeof useStableQuery<{ id: string; label: string }>>;
  render(() => {
    result = useStableQuery(() => {
      revision();
      return {
        queryKey: ["example-stops", { lat: 1, lon: 2 }],
        queryFn: fetchItems,
        getKey: (item) => item.id,
        isEqual: (a, b) => a.id === b.id && a.label === b.label,
      };
    });
    return (
      <div>
        {result
          .items()
          .map((item) => item.label)
          .join(", ")}
      </div>
    );
  });
  await waitFor(() => expect(result.items()).toHaveLength(1));
  const initial = result.items();
  for (let revision = 1; revision <= 6; revision++) {
    setRevision(revision);
    flush();
  }
  expect(result.items()).toBe(initial);
  await result.query.refetch();
  flush();
  expect(result.items()).toBe(initial);
  expect(fetchItems).toHaveBeenCalledTimes(2);
});
