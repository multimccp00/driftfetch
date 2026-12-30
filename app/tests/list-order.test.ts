import { expect, it } from "vitest";
import { listRank } from "../src/format";
import type { Job } from "../src/shared";

it("lists running downloads first and limit waits last", () => {
  const jobs = [
    { id: "held", status: "queued", limitHeld: true },
    { id: "waiting", status: "queued" },
    { id: "limited", status: "failed", retryAt: 1, failureCode: "RATE_LIMIT" },
    { id: "running", status: "downloading" },
  ] as Job[];
  expect(
    jobs.sort((a, b) => listRank(a) - listRank(b)).map((j) => j.id),
  ).toEqual(["running", "waiting", "held", "limited"]);
});
