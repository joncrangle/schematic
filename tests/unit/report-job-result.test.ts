import { expect, it } from "vitest";
import { reportJobResult } from "../../scripts/report-job-result";

it("keeps one open issue per failing job and closes it when the job succeeds", async () => {
  const issues: { number: number; title: string; body: string; state: string }[] = [
    { number: 1, title: "Scheduled job failing: Other", body: "", state: "open" },
  ];
  const github = (async (input: string, init?: RequestInit) => {
    const { pathname } = new URL(input);
    const id = Number(/issues\/(\d+)/.exec(pathname)?.[1]);
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (init?.method === "GET") return Response.json(issues.filter((i) => i.state === "open"));
    if (init?.method === "PATCH")
      Object.assign(
        issues.find((i) => i.number === id)!,
        body,
      );
    else if (!id) issues.push({ number: issues.length + 1, state: "open", ...body });
    return Response.json({});
  }) as typeof fetch;
  const report = (result: string, run: string) =>
    reportJobResult(
      { job: "Nightly", result, run, repository: "o/r", token: "t", now: new Date(0) },
      github,
    );

  expect(await report("success", "1")).toBe("unchanged");
  expect(await report("failure", "2")).toBe("opened");
  expect(await report("cancelled", "3")).toBe("updated");
  expect(await report("failure", "4")).toBe("updated");
  expect(issues).toHaveLength(2);
  expect(issues[1]!.body.match(/Latest failure: run 4/g)).toHaveLength(1);
  expect(issues[1]!.body).not.toContain("run 3");
  expect(await report("success", "5")).toBe("closed");
  expect(issues.map(({ state }) => state)).toEqual(["open", "closed"]);
});
