import { BrowserWindow, type Session } from "electron";
import type { Job } from "../src/shared";
import { browserUserAgent } from "./sessions";
import { maxCollectionEntries, normalizeUrl } from "./core";

type Entries = NonNullable<Job["entries"]>;

/** A Facebook group's media tab (photos and videos shared in the group). */
export function isFacebookGroupMedia(url: string): boolean {
  try {
    const u = new URL(url);
    return (
      /^(?:www|m|web|mbasic)\.facebook\.com$/i.test(u.hostname) &&
      /^\/groups\/[^/]+\/(?:media|photos|videos)\/?$/i.test(u.pathname)
    );
  } catch {
    return false;
  }
}

/** One page link and the thumbnail inside it, as read from the group's media grid. */
export interface MediaAnchor {
  href: string;
  src?: string;
}

/**
 * Turns grid links into queueable pages: photos for gallery-dl, videos for yt-dlp.
 * The same item appears under several link shapes, so each is keyed by its ID.
 */
export function mediaEntries(anchors: MediaAnchor[]): Entries {
  const seen = new Map<string, Entries[number]>();
  for (const { href, src } of anchors) {
    let u: URL;
    try {
      u = new URL(href, "https://www.facebook.com/");
    } catch {
      continue;
    }
    if (!/(^|\.)facebook\.com$/i.test(u.hostname)) continue;
    const photo =
      /^\/photo(?:\.php|\/)?$/i.test(u.pathname) && u.searchParams.get("fbid");
    const video =
      u.searchParams.get("v") && /^\/(?:watch|photo\.php)/i.test(u.pathname)
        ? u.searchParams.get("v")
        : /^\/(?:[^/]+\/)*(?:videos|reel)\/(\d+)/i.exec(u.pathname)?.[1];
    const id = photo || video;
    if (!id || !/^\d{5,25}$/.test(id) || seen.has(id)) continue;
    seen.set(id, {
      id,
      title: `${photo ? "Photo" : "Video"} ${id}`,
      url: photo
        ? `https://www.facebook.com/photo/?fbid=${id}`
        : `https://www.facebook.com/watch/?v=${id}`,
      thumbnail: normalizeUrl(src || "") || undefined,
    });
  }
  return [...seen.values()];
}

const collect = `(() => {
  const out = [];
  for (const a of document.querySelectorAll("a[href]")) {
    const h = a.getAttribute("href");
    if (!/fbid=|\\/videos\\/|\\/reel\\/|[?&]v=/.test(h)) continue;
    out.push({ href: a.href, src: a.querySelector("img")?.src });
  }
  window.scrollTo(0, document.documentElement.scrollHeight);
  return { out, login: /\\/(?:login|checkpoint)\\b/.test(location.pathname) };
})()`;

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done);
  });

/**
 * Reads a group's media tab in a hidden window that shares the saved built-in
 * browser sign-in, scrolling until the feed stops growing.
 */
export async function readFacebookGroupMedia(
  url: string,
  accounts: Session,
  signal: AbortSignal,
  maxItems = 2000,
): Promise<Partial<Job>> {
  const window = new BrowserWindow({
    show: false,
    width: 1280,
    height: 1600,
    webPreferences: {
      session: accounts,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  const stop = () => window.destroy();
  signal.addEventListener("abort", stop);
  try {
    window.webContents.setUserAgent(browserUserAgent(accounts.getUserAgent()));
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    // The grid is real-looking pages only: nothing is downloaded by this window.
    await window.loadURL(url.replace(/^http:/i, "https:"));
    const found = new Map<string, Entries[number]>();
    let idle = 0;
    // ponytail: stops after 4 scrolls with nothing new; a very slow connection may cut a huge group short.
    while (idle < 4 && found.size < maxItems) {
      signal.throwIfAborted();
      const page = await window.webContents.executeJavaScript(collect);
      if (page.login)
        throw new Error(
          "Facebook asked to log in. Session expired or login required.",
        );
      const before = found.size;
      for (const entry of mediaEntries(page.out))
        if (!found.has(entry.id)) found.set(entry.id, entry);
      idle = found.size > before ? 0 : idle + 1;
      await sleep(1800, signal);
    }
    signal.throwIfAborted();
    if (!found.size)
      throw new Error(
        "Facebook showed no media. Session expired or login required, or the group is private to members.",
      );
    const entries = [...found.values()].slice(0, maxCollectionEntries);
    return {
      title: `Facebook group ${/\/groups\/([^/]+)/i.exec(new URL(url).pathname)?.[1]} media`,
      source: "facebook.com",
      resolvedUrl: url,
      status: "collection",
      linkType: "collection",
      entries,
      collectionLimited: found.size >= maxItems,
    };
  } finally {
    signal.removeEventListener("abort", stop);
    if (!window.isDestroyed()) window.destroy();
  }
}
