import { expect, test } from "vitest";
import { listed } from "../electron/listed";
import { uniqueCollectionEntries } from "../electron/collections";
import { collectionNoun, entryCount } from "../src/format";
import type { Job } from "../src/shared";

const entries = Array.from({ length: 111_582 }, (_, n) => ({
  id: `ab${n}`,
  title: `Image ${n + 1}`,
  url: `https://w.wallhaven.cc/full/ab/wallhaven-ab${n}.jpg`,
  thumbnail: `https://th.wallhaven.cc/small/ab/ab${n}.jpg`,
}));
const job = {
  id: "a",
  status: "collection",
  collectionKind: "images",
  entries,
} as Job;

test("a huge list reaches the window as a count, not as 100,000 items", () => {
  const sent = listed(job);
  expect(JSON.stringify(sent).length).toBeLessThan(500);
  expect(entryCount(sent)).toBe(111_582);
  expect(collectionNoun(sent)).toBe("images");
  expect(sent.thumbnailUrl).toBe(entries[0].thumbnail);
  expect(job.entries).toHaveLength(111_582);
  const chosen = listed({
    ...job,
    status: "downloading",
    entries: undefined,
    imageUrls: uniqueCollectionEntries(entries).map((e) => e.url),
  });
  expect(chosen.imageUrls).toBeUndefined();
});

test("a short list is sent as it is", () => {
  const small = { ...job, entries: entries.slice(0, 5) };
  expect(listed(small)).toBe(small);
});
