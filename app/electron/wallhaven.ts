import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import type { Job } from "../src/shared";
import { maxCollectionEntries } from "./core";
import type { Running } from "./engine";

/** Results on one page of the Wallhaven API, which gallery-dl reads in order. */
const perPage = 24;

/** Listings long enough that reading them again from the top trips the rate limit. */
export function isWallhavenListing(raw: string): boolean {
  const url = new URL(raw);
  return (
    /^(www\.)?wallhaven\.cc$/i.test(url.hostname) &&
    /^\/(search|toplist|latest|hot)\/?$/i.test(url.pathname)
  );
}

/**
 * Lists a search as direct file links, saving each to `file` as it arrives.
 * A run that is stopped or fails continues from its first unfinished page.
 */
export async function listWallhaven(
  url: string,
  file: string,
  run: (pageUrl: string, onLine: (line: string) => void) => Running,
  found: (count: number) => void,
): Promise<Partial<Job>> {
  let saved: string[] = [];
  try {
    saved = readFileSync(file, "utf8").split("\n").filter(Boolean);
  } catch {
    /* Nothing saved yet. */
  }
  // A half-read page is read again in full.
  saved.length -= saved.length % perPage;
  writeFileSync(file, saved.map((link) => link + "\n").join(""));
  const pageUrl = new URL(url);
  const first = Number(pageUrl.searchParams.get("page")) || 1;
  pageUrl.searchParams.set("page", String(first + saved.length / perPage));
  let count = saved.length;
  if (count) found(count);
  const result = await run(pageUrl.href, (line) => {
    if (!line.startsWith("https://")) return;
    appendFileSync(file, line + "\n");
    saved.push(line);
    if (++count % perPage === 0) found(count);
  }).done;
  if (result.timedOut) throw new Error("DRIFTFETCH_TIMEOUT");
  if (result.code !== 0) throw new Error(result.stderr);
  // New uploads push results onto the next page, so a link can show up twice.
  const links = [...new Set(saved)];
  if (!links.length) throw new Error("DRIFTFETCH_NO_IMAGES");
  const term = pageUrl.searchParams.get("q") || pageUrl.pathname.slice(1);
  return {
    title: `Wallhaven ${term}`.slice(0, 200),
    source: "wallhaven.cc",
    resolvedUrl: url,
    // Not "GalleryDL:": the chosen links download directly, without reading the search again.
    mediaKey: `Wallhaven:${url}`,
    status: "collection",
    linkType: "image gallery",
    collectionKind: "images",
    entries: links.slice(0, maxCollectionEntries).map((link, index) => {
      const code = /wallhaven-(\w+)\.\w+$/.exec(link)?.[1];
      return {
        id: code ?? String(index),
        title: `Image ${index + 1}`,
        url: link,
        thumbnail: code
          ? `https://th.wallhaven.cc/small/${code.slice(0, 2)}/${code}.jpg`
          : undefined,
      };
    }),
    collectionLimited: links.length > maxCollectionEntries,
  };
}
