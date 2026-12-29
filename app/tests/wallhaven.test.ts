import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { listWallhaven } from "../electron/wallhaven";

const link = (n: number) =>
  `https://w.wallhaven.cc/full/ab/wallhaven-ab${String(n).padStart(4, "0")}.jpg`;

test("a stopped listing continues from its first unfinished page", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "wallhaven-"));
  const file = path.join(dir, "links.txt");
  const url = "https://wallhaven.cc/search?q=landscapes&page=3";
  const asked: string[] = [];
  const list = (from: number, to: number, code: number) =>
    listWallhaven(
      url,
      file,
      (pageUrl, onLine) => {
        asked.push(new URL(pageUrl).searchParams.get("page")!);
        for (let n = from; n < to; n++) onLine(link(n));
        return {
          done: Promise.resolve({
            code,
            stdout: "",
            stderr: "429",
            timedOut: false,
          }),
        } as any;
      },
      () => {},
    );

  // One full page and part of the next, then cut off.
  await expect(list(0, 30, 1)).rejects.toThrow("429");
  const listed = await list(24, 50, 0);

  expect(asked).toEqual(["3", "4"]);
  expect(listed.entries?.map((entry) => entry.url)).toEqual(
    Array.from({ length: 50 }, (_, n) => link(n)),
  );
  expect(readFileSync(file, "utf8").split("\n").length).toBe(51);
  rmSync(dir, { recursive: true });
});
