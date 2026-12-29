import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { Action, Job, Settings } from "../src/shared";
import { Store } from "./store";
import {
  Engine,
  galleryDlLinks,
  galleryDlMetadata,
  imageGalleryMetadata,
  metadataJob,
  type Running,
} from "./engine";
import { isFacebookGroupMedia, readFacebookGroupMedia } from "./facebook-group";
import { Sessions } from "./sessions";
import { largeList } from "./listed";
import { isWallhavenListing, listWallhaven } from "./wallhaven";
import { failureCode } from "../shared/diagnostics";
import { hideSecretOptions, type Extensions } from "./extensions";
import { uniqueCollectionEntries } from "./collections";
import { incompleteCollection } from "../shared/collection-discovery";
import { reportedDownloadFile } from "./download-files";
import { savedFileQuality } from "../shared/quality";
import {
  isAccountLocked,
  isAccountSuspended,
  isAccountWarning,
  isPrivateProfile,
  isProtectedSource,
  isRateLimited,
  protectedCooldown,
  rateLimitWait,
  requiredSpace,
  retryDelay,
  scheduleAllows,
  sourceLimits,
} from "../shared/transfer-policy";
import {
  domainOf,
  friendlyError,
  onlyFileFailures,
  instagramProfile,
  rateLimited,
  redditFeed,
  headFollowingRedirects,
  outputLocation,
  maxLinksPerBatch,
  parseLinks,
  sanitizeSettings,
  recoveryStatus,
} from "./core";

type Token = {
  process?: Running;
  stop: boolean;
  done?: Promise<void>;
  controller?: AbortController;
};
/** Stops an engine run as soon as it announces a rate-limit wait. */
function stopOnRateLimit(running: Running | undefined) {
  let seen = "";
  running?.child?.stderr?.on("data", (chunk) => {
    seen = (seen + chunk).slice(-4000);
    if (rateLimitWait(seen) !== undefined) void running.stop();
  });
}
// Profile parts gallery-dl can be asked for again on their own.
const profileParts = ["posts", "reels", "stories", "highlights", "tagged"];
function partialProfileFailure(result: {
  stderr: string;
  partErrors?: Record<string, string>;
}): NonNullable<Job["partialFailure"]> {
  const failed = Object.entries(result.partErrors ?? {}).filter(([part]) =>
    profileParts.includes(part),
  );
  return {
    parts: failed.map(([part]) => part),
    // Only single files failed, so the profile itself was read to the end.
    ...(failed.length &&
      failed.every(([, msg]) => msg.startsWith("[download]")) && {
        filesOnly: true,
      }),
    // Raw engine output can hold signed URLs; the renderer gets the plain reason.
    error: friendlyError(failed[0]?.[1] || result.stderr),
  };
}
export class Queue {
  jobs: Job[];
  settings: Settings;
  stopping = false;
  private sleeping = false;
  maintenance = false;
  private running = new Map<string, Token>();
  private resolving = new Set<string>();
  /** Checks that run for hours; they do not take one of the check slots. */
  private longListings = new Set<string>();
  private timer: ReturnType<typeof setInterval>;
  private ticking = false;
  private checkingFiles = false;
  /** Highest queueOrder handed out; new links go after it. */
  private maxQueueOrder = 0;
  private reservations = new Map<
    string,
    { disk: number | bigint; bytes: number }
  >();
  constructor(
    private store: Store,
    defaults: Settings,
    private engine: Engine,
    private sessions: Sessions,
    private changed: () => void,
    private extensions?: Extensions,
  ) {
    this.settings = sanitizeSettings(defaults, store.settings(defaults));
    this.jobs = store.jobs();
    // Rewrite only rows the recovery pass changed, in one commit.
    this.store.transaction(() => {
      for (const job of this.jobs) {
        const before = JSON.stringify(job);
        job.refreshing = false;
        this.maxQueueOrder = Math.max(
          this.maxQueueOrder,
          job.queueOrder ?? job.createdAt,
        );
        if (job.collectionKind === "images" && job.entries) {
          job.entries = uniqueCollectionEntries(job.entries);
          job.discoveredItems = job.entries.length;
        }
        job.status = recoveryStatus(
          job.status,
          this.autoFor(job.source) && !job.holdForReview,
        );
        if (JSON.stringify(job) !== before) this.store.saveJob(job);
      }
    });
    this.timer = setInterval(() => void this.tick().catch(() => {}), 1000);
    this.timer.unref();
  }
  async tick(now = new Date()) {
    if (this.ticking || this.stopping) return;
    this.ticking = true;
    try {
      if (!scheduleAllows(this.settings, now)) {
        for (const job of this.jobs) {
          if (job.status !== "downloading") continue;
          const token = this.running.get(job.id);
          if (!token || token.stop) continue;
          token.stop = true;
          this.save(job, {
            status: "queued",
            scheduleHeld: true,
            speed: undefined,
            eta: undefined,
          });
          await token.process?.stop();
          await token.done;
        }
      }
      // A profile run sends thousands of requests, so the limit also stops a run
      // that is already going; it resumes from its cursors once the day turns.
      for (const job of this.jobs) {
        const limit = this.dailyLimit(job);
        const token = this.running.get(job.id);
        if (
          !limit ||
          job.overrideLimit ||
          job.status !== "downloading" ||
          !token ||
          token.stop ||
          !isProtectedSource(job.source || domainOf(job.originalUrl)) ||
          this.store.usage(this.usageKey(job)) + this.engine.liveRequests(job) <
            limit
        )
          continue;
        token.stop = true;
        this.save(job, {
          status: "queued",
          limitHeld: true,
          speed: undefined,
          eta: undefined,
        });
        await token.process?.stop();
        await token.done;
      }
      for (const job of this.jobs) {
        if (!job.retryAt) continue;
        if (!this.settings.automaticRetries)
          this.save(job, { retryAt: undefined });
        else if (job.status === "failed" && job.retryAt <= now.getTime())
          this.save(job, {
            status: job.failureStage === "extraction" ? "resolving" : "queued",
            retryAt: undefined,
          });
      }
      this.pump();
    } finally {
      this.ticking = false;
    }
  }
  async checkFiles() {
    if (this.checkingFiles || this.stopping) return;
    this.checkingFiles = true;
    try {
      for (const job of this.jobs) {
        if (
          job.status !== "completed" ||
          (job.linkType === "profile" && !job.filePath)
        )
          continue;
        const stat = job.filePath
          ? await fs.stat(job.filePath).catch(() => null)
          : null;
        if (this.stopping || !this.jobs.includes(job)) return;
        const missing = !stat?.isFile();
        if (job.fileMissing !== missing)
          this.save(job, { fileMissing: missing });
      }
    } finally {
      this.checkingFiles = false;
    }
  }
  reorder(id: string, beforeId?: string, after = false) {
    const waiting = this.jobs
      .filter(
        (j) =>
          ["queued", "review", "paused", "failed"].includes(j.status) &&
          !this.running.has(j.id),
      )
      .sort(
        (a, b) => (a.queueOrder ?? a.createdAt) - (b.queueOrder ?? b.createdAt),
      );
    const job = waiting.find((j) => j.id === id);
    if (!job) throw new Error("Only waiting downloads can be reordered.");
    if (beforeId === id) return;
    const rest = waiting.filter((j) => j !== job);
    const index = beforeId ? rest.findIndex((j) => j.id === beforeId) : 0;
    if (index < 0) throw new Error("That download is no longer waiting.");
    rest.splice(index + (beforeId && after ? 1 : 0), 0, job);
    rest.forEach((item, i) => this.save(item, { queueOrder: i }));
  }
  /** Protected sources (Instagram) that are cooling down after a rate limit, by site, until this time. */
  private cooldowns = new Map<string, number>();
  /** Called once when a protected source pauses itself, so the app can tell the user. */
  onHold?: (source: string, minutes: number, suspended: boolean) => void;
  /** Each protected site has its own daily limit. */
  private dailyLimit(job: Job) {
    return /(^|\.)facebook\.com$/i.test(job.source || domainOf(job.originalUrl))
      ? this.settings.facebookDailyRequests
      : this.settings.instagramDailyRequests;
  }
  /** Today's request count for the sign-in this job uses, kept per day. */
  private usageKey(job: Job) {
    const site = this.siteOf(job.source || domainOf(job.originalUrl)).split(
      ".",
    )[0];
    return `${site}:${job.usePrivateAccount ? "private" : "usual"}:${new Date().toLocaleDateString("sv")}`;
  }
  /** Today's requests to one protected site (instagram, facebook) per sign-in, including runs still going. */
  protectedUsage(site: "instagram" | "facebook") {
    const day = new Date().toLocaleDateString("sv");
    const used = {
      usual: this.store.usage(`${site}:usual:${day}`),
      private: this.store.usage(`${site}:private:${day}`),
    };
    for (const job of this.jobs)
      if (
        job.status === "downloading" &&
        isProtectedSource(job.source || domainOf(job.originalUrl)) &&
        this.siteOf(job.source || domainOf(job.originalUrl)).split(".")[0] ===
          site
      )
        used[job.usePrivateAccount ? "private" : "usual"] +=
          this.engine.liveRequests(job);
    return used;
  }
  /** Instagram work waits once its sign-in has used today's requests. */
  private overLimit(job: Job) {
    const limit = this.dailyLimit(job);
    const held =
      !!limit &&
      !job.overrideLimit &&
      isProtectedSource(job.source || domainOf(job.originalUrl)) &&
      this.store.usage(this.usageKey(job)) >= limit;
    if (held !== !!job.limitHeld)
      this.save(job, { limitHeld: held || undefined });
    return held;
  }
  // ponytail: probes and single links count as one request each; only profile
  // runs report a real count, so a run is stopped by its live count, not the saved one.
  private countRequests(job: Job, count = 1) {
    if (isProtectedSource(job.source || domainOf(job.originalUrl)))
      this.store.addUsage(this.usageKey(job), count);
  }
  private siteOf(source: string | undefined) {
    return (source ?? "").split(".").slice(-2).join(".");
  }
  /** Cooldowns and the daily limit are per account: a site's usual and private sign-ins are separate. */
  private accountOf(job: Job) {
    return `${this.siteOf(job.source || domainOf(job.originalUrl))}:${job.usePrivateAccount ? "private" : "usual"}`;
  }
  private cooling(job: Job) {
    const until = this.cooldowns.get(this.accountOf(job));
    return !!until && until > Date.now();
  }
  /** When a waiting job can start again: its account's cooldown, or the next day's limit reset. */
  private blockedUntil(job: Job): number | undefined {
    const until = this.cooldowns.get(this.accountOf(job));
    if (until && until > Date.now()) return until;
    // Link checks are allowed past the limit: they tell the app which sign-in the link needs.
    const limit = this.dailyLimit(job);
    if (
      job.status === "queued" &&
      limit &&
      !job.overrideLimit &&
      isProtectedSource(job.source || domainOf(job.originalUrl)) &&
      this.store.usage(this.usageKey(job)) >= limit
    ) {
      const midnight = new Date();
      midnight.setHours(24, 0, 0, 0);
      return midnight.getTime();
    }
    return undefined;
  }
  /** Link checks kept until their download finishes, by sign-in and pasted link, so a retry does not spend requests again. */
  private checkCache = new Map<string, Partial<Job>>();
  /** Links a check found only the private-profiles sign-in can see, until their download finishes. */
  private privateLinks = new Set<string>();
  private checkKey(job: Job, url: string) {
    return `${this.accountOf(job)}|${url}`;
  }
  private wakeTimer?: ReturnType<typeof setTimeout>;
  /** Pumps again when the earliest blocked job can run, so a held link is not left waiting for another event. */
  private scheduleWake() {
    let at: number | undefined;
    for (const job of this.jobs) {
      if (
        !["queued", "resolving"].includes(job.status) ||
        this.running.has(job.id)
      )
        continue;
      const until = this.blockedUntil(job);
      if (until !== undefined && (at === undefined || until < at)) at = until;
    }
    clearTimeout(this.wakeTimer);
    if (at !== undefined)
      this.wakeTimer = setTimeout(
        () => this.pump(),
        Math.max(0, at - Date.now()) + 1000,
      );
  }
  /** Stops the rate-limited source instead of retrying: the account is at risk, not just the download. */
  private holdSource(job: Job, raw: string, stage: "extraction" | "download") {
    const source = job.source || domainOf(job.originalUrl);
    const until = Date.now() + protectedCooldown(raw);
    const minutes = Math.round((until - Date.now()) / 60_000);
    const first = !this.cooling({ ...job, source });
    this.cooldowns.set(this.accountOf({ ...job, source }), until);
    const suspended = isAccountSuspended(raw);
    // Trying a suspended account again every hour could only make it worse.
    const resumes = this.settings.automaticRetries && !suspended;
    const error = suspended
      ? `${source} says this account is suspended, so downloads from it have stopped. Open ${source} in your browser and follow what it asks. Press Retry once the account works again, or Cancel to stop.`
      : `${
          isAccountWarning(raw)
            ? `${source} sent DriftFetch to its sign-in or security-check page`
            : `${source} asked DriftFetch to slow down`
        }, so downloads from it are paused for about ${minutes} minutes to protect your account. ${
          isAccountWarning(raw)
            ? `Open ${source} in your browser and clear any security prompt first; if you were signed out, sign in again there or in Settings → Sites & sign-ins. `
            : ""
        }${
          resumes
            ? "They resume by themselves. Press Retry to continue now, or Cancel to stop."
            : "Press Retry to continue, or Cancel to stop."
        }`;
    const patch: Partial<Job> = {
      status: "failed",
      retryAt: resumes ? until : undefined,
      speed: undefined,
      eta: undefined,
      error,
    };
    this.save(job, {
      ...patch,
      failureStage: stage,
      failureCode: failureCode(raw),
      checkedEngineVersion: this.engine.info.version,
    });
    // Everything else waiting on the same sign-in holds too; running ones fail on their own.
    for (const other of this.jobs)
      if (
        other !== job &&
        this.accountOf(other) === this.accountOf({ ...job, source }) &&
        ["queued", "resolving"].includes(other.status) &&
        !this.running.has(other.id)
      )
        this.save(other, {
          ...patch,
          failureStage:
            other.status === "resolving" ? "extraction" : "download",
        });
    if (first) this.onHold?.(source, minutes, suspended);
  }
  private fail(job: Job, err: unknown, stage: "extraction" | "download") {
    const raw = String(err),
      attempts = job.retryCount || 0,
      source = job.source || domainOf(job.originalUrl);
    if (
      isProtectedSource(source) &&
      (isRateLimited(raw) || isAccountWarning(raw))
    ) {
      this.holdSource(job, raw, stage);
      return;
    }
    // The usual sign-in cannot see this profile: try once more with the
    // private-profiles one, which only ever handles such profiles.
    if (
      isPrivateProfile(raw) &&
      !job.usePrivateAccount &&
      this.sessions.hasPrivate(source)
    ) {
      // The account is now known for this link: remember it until its download finishes,
      // so later checks go straight to the private-profiles sign-in.
      this.privateLinks.add(job.originalUrl);
      this.save(job, {
        // A link not yet checked goes back to checking, now with the private-profiles sign-in.
        status: job.mediaKey ? "queued" : "resolving",
        usePrivateAccount: true,
        error: undefined,
        failureStage: undefined,
        retryAt: undefined,
        speed: undefined,
        eta: undefined,
      });
      return;
    }
    const delay = this.settings.automaticRetries
      ? retryDelay(raw, attempts)
      : undefined;
    this.save(job, {
      status: "failed",
      failureStage: stage,
      failureCode: failureCode(err),
      checkedEngineVersion: this.engine.info.version,
      error: raw.includes("FFmpeg unavailable")
        ? "FFmpeg is missing. Reinstall DriftFetch to restore the bundled tools."
        : raw.includes("DRIFTFETCH_LOW_SPACE")
          ? "Not enough free space to safely start this download. Free up space on the destination drive, then retry."
          : friendlyError(raw),
      retryCount: delay ? attempts + 1 : attempts,
      retryAt: delay ? Date.now() + delay : undefined,
      speed: undefined,
      eta: undefined,
    });
  }
  /**
   * Whether this profile was saved completely before (by this or another
   * download), so everything older than the newest saved posts is on disk.
   * Without that history the profile is read in full, which is always safe.
   */
  private syncedBefore(job: Job) {
    return (
      job.linkType === "profile" &&
      this.jobs.some(
        (other) =>
          other.mediaKey === job.mediaKey &&
          !!other.finishedAt &&
          (!other.partialFailure || other.partialFailure.filesOnly),
      )
    );
  }
  /** When each job was last written to SQLite, so progress ticks can skip it. */
  private persistedAt = new WeakMap<Job, number>();
  save(job: Job, patch: Partial<Job> = {}, persist = true) {
    // A finished download no longer needs its link check, so the cache entry goes with it.
    if (patch.status === "completed") {
      this.checkCache.delete(this.checkKey(job, job.originalUrl));
      this.privateLinks.delete(job.originalUrl);
    }
    Object.assign(job, patch, { updatedAt: Date.now() });
    if (persist) {
      this.store.saveJob(job);
      this.persistedAt.set(job, job.updatedAt);
    }
    this.changed();
  }
  addLinks(
    text: string,
    {
      force = false,
      origin = "manual",
      review = false,
      gallery,
      groupName,
      extra,
    }: {
      force?: boolean;
      origin?: "clipboard" | "manual";
      review?: boolean;
      gallery?: { folder: string; source: string };
      groupName?: string;
      /** Applied to every job created, e.g. the title/referer of a collection entry. */
      extra?: Partial<Job>;
    } = {},
  ) {
    let duplicates = 0;
    const created: Job[] = [];
    const found = parseLinks(text);
    const truncated = Math.max(0, found.length - maxLinksPerBatch);
    for (const url of found.slice(0, maxLinksPerBatch)) {
      const existing = this.jobs.find(
        (j) =>
          (j.originalUrl === url || j.resolvedUrl === url) &&
          // A failed extraction must never permanently suppress a later copy:
          // the engine, account state, or DriftFetch itself may have changed.
          !["cancelled", "duplicate", "failed"].includes(j.status),
      );
      if (existing && !force) {
        this.store.saveCapture({
          id: randomUUID(),
          at: Date.now(),
          origin,
          source: domainOf(url),
          jobId: existing.id,
          duplicate: true,
        });
        duplicates++;
        continue;
      }
      const job: Job = {
        id: randomUUID(),
        originalUrl: url,
        title: "Video link",
        source: domainOf(url),
        status: "resolving",
        progress: 0,
        force,
        holdForReview: review,
        galleryFolder: gallery?.folder,
        gallerySource: gallery?.source,
        groupName,
        createdAt: Date.now(),
        queueOrder: (this.maxQueueOrder = Math.max(
          Date.now(),
          this.maxQueueOrder + 1,
        )),
        updatedAt: Date.now(),
        ...extra,
      };
      this.jobs.push(job);
      this.store.saveCapture({
        id: randomUUID(),
        at: Date.now(),
        origin,
        source: domainOf(url),
        jobId: job.id,
        duplicate: false,
      });
      this.save(job);
      created.push(job);
    }
    this.pump();
    this.changed();
    return { added: created.length, duplicates, truncated, jobs: created };
  }
  setFormat(id: string, formatId: string) {
    const job = this.jobs.find((j) => j.id === id);
    if (
      !job ||
      this.running.has(id) ||
      job.targetDir ||
      !["review", "queued", "failed"].includes(job.status)
    )
      throw new Error(
        "Choose quality before starting the transfer. For an existing file, add a new copy with Auto-download off.",
      );
    if (formatId && !job.formats?.some((f) => f.id === formatId))
      throw new Error("That format is not available for this video.");
    this.save(job, { selectedFormatId: formatId || undefined });
  }
  async refreshFormats(id: string) {
    const job = this.jobs.find((j) => j.id === id);
    if (
      !job ||
      this.running.has(id) ||
      this.stopping ||
      this.maintenance ||
      this.engine.info.busy
    )
      throw new Error(
        "Pause this item and wait for its worker to stop before rechecking formats.",
      );
    const token: Token = { stop: false };
    this.running.set(id, token);
    // Deliberately outside the 2-slot resolve cap: a recheck is user-initiated and bounded by its own timeout.
    this.resolving.add(id);
    this.save(job, {
      refreshing: true,
      formatsError: undefined,
      retryAt: undefined,
      ...(job.status === "queued"
        ? { status: "review" as const, holdForReview: true }
        : {}),
    });
    token.done = (async () => {
      let auth: Awaited<ReturnType<Sessions["argumentsFor"]>> | undefined;
      try {
        const url = job.resolvedUrl || job.originalUrl;
        auth = await this.sessions.argumentsFor(url, job.usePrivateAccount);
        if (token.stop) return;
        token.process = this.engine.probe(url, auth.args);
        const result = await token.process.done;
        this.countRequests(job);
        if (token.stop) return;
        if (result.timedOut) throw new Error("DRIFTFETCH_TIMEOUT");
        if (result.code !== 0) throw new Error(result.stderr);
        const metadata = metadataJob(
          JSON.parse(result.stdout),
          job.originalUrl,
        );
        if (
          metadata.status === "collection" ||
          (job.mediaKey && metadata.mediaKey !== job.mediaKey)
        )
          throw new Error(
            "The page now identifies a different video or collection. Add its link separately.",
          );
        this.save(job, {
          formats: metadata.formats,
          ...(!job.mediaKey && job.status !== "completed"
            ? {
                ...metadata,
                status: "review" as const,
                holdForReview: true,
                error: undefined,
                failureStage: undefined,
              }
            : {}),
          availableHeight: metadata.availableHeight,
          preferredFormatId: metadata.preferredFormatId,
          selectedFormatId:
            !job.targetDir &&
            !metadata.formats?.some((f) => f.id === job.selectedFormatId)
              ? undefined
              : job.selectedFormatId,
          ...(job.status !== "completed" ? { quality: metadata.quality } : {}),
          formatsCheckedAt: Date.now(),
          checkedEngineVersion: this.engine.info.version,
          linkType: metadata.linkType,
        });
      } catch (error) {
        if (!token.stop)
          this.save(job, {
            formatsError: String(error).includes("different video")
              ? "This page now identifies a different video or collection. Add its link separately."
              : friendlyError(String(error)),
          });
      } finally {
        await auth?.cleanup().catch(() => {});
        this.save(job, { refreshing: false });
        this.running.delete(id);
        this.resolving.delete(id);
        this.pump();
      }
    })();
    await token.done;
  }
  pump() {
    if (
      this.stopping ||
      this.sleeping ||
      this.maintenance ||
      this.engine.info.busy ||
      !this.engine.info.available
    )
      return;
    this.scheduleWake();
    for (const job of this.jobs) {
      if (
        job.status === "resolving" &&
        !this.running.has(job.id) &&
        !this.cooling(job) &&
        this.resolving.size - this.longListings.size < 2
      ) {
        this.resolving.add(job.id);
        const token: Token = { stop: false };
        this.running.set(job.id, token);
        token.done = this.resolve(job, token).finally(() => {
          this.resolving.delete(job.id);
          this.longListings.delete(job.id);
          this.running.delete(job.id);
          this.pump();
        });
      }
    }
    let active = [...this.running.keys()].filter(
      (id) => !this.resolving.has(id),
    ).length;
    if (!scheduleAllows(this.settings)) return;
    for (const job of [...this.jobs].sort(
      (a, b) => (a.queueOrder ?? a.createdAt) - (b.queueOrder ?? b.createdAt),
    ))
      if (
        job.status === "queued" &&
        !this.running.has(job.id) &&
        !this.cooling(job) &&
        !this.overLimit(job) &&
        (this.settings.concurrency === 0 ||
          active < this.settings.concurrency) &&
        this.sourceHasRoom(job)
      ) {
        active++;
        const token: Token = { stop: false };
        this.running.set(job.id, token);
        token.done = this.download(job, token).finally(() => {
          this.running.delete(job.id);
          this.pump();
        });
      }
  }
  /** Respects the per-source limit on simultaneous downloads. */
  private sourceHasRoom(job: Job) {
    const limit = sourceLimits(this.settings, job.source).maxSimultaneous;
    if (!limit) return true;
    const site = (source?: string) => source?.split(".").slice(-2).join(".");
    const running = this.jobs.filter(
      (j) =>
        j.id !== job.id &&
        this.running.has(j.id) &&
        !this.resolving.has(j.id) &&
        site(j.source) === site(job.source),
    ).length;
    return running < limit;
  }
  private sourceRule(source: string | undefined) {
    return this.settings.sourceRules.find(
      (item) =>
        !!source &&
        (source === item.source || source.endsWith("." + item.source)),
    );
  }
  private autoFor(source: string | undefined) {
    return this.sourceRule(source)?.autoDownload ?? this.settings.autoDownload;
  }
  private acceptCollection(job: Job, metadata: Partial<Job>) {
    const entries =
      metadata.collectionKind === "images" && metadata.entries
        ? uniqueCollectionEntries(metadata.entries)
        : metadata.entries;
    this.save(job, {
      ...metadata,
      entries,
      discoveredItems: entries
        ? new Set(entries.map((entry) => entry.id || entry.url)).size
        : undefined,
    });
    // A post read by gallery-dl with a single item has nothing to choose: treat
    // it like one video or image. Searches keep their list.
    const single =
      job.mediaKey?.startsWith("GalleryDL:") &&
      job.collectionKind === "images" &&
      job.entries?.length === 1;
    if (
      single ||
      (!job.holdForReview &&
        !this.settings.previewCollections &&
        (this.sourceRule(job.source)?.autoDownload ??
          this.settings.autoDownloadCollections) &&
        job.collectionKind === "images" &&
        job.entries?.length)
    )
      this.selectCollection(
        job.id,
        (job.entries || []).map((entry) => entry.id),
      );
  }
  private async resolve(job: Job, token: Token) {
    let auth: Awaited<ReturnType<Sessions["argumentsFor"]>> | undefined;
    const controller = (token.controller = new AbortController());
    let expired = false;
    const expire = () => {
      expired = true;
      controller.abort();
      void token.process?.stop();
    };
    let deadline = setTimeout(expire, 120_000);
    try {
      this.save(job, {
        collectionReadAttempts: undefined,
        collectionDiscovery: undefined,
        extensionChecks: undefined,
      });
      const readExtension = (url: string, stage: "submitted" | "redirect") =>
        this.extensions?.resolve(
          url,
          controller.signal,
          (domain, fields) => this.sessions.credentialsFor(domain, fields),
          (collectionReadAttempts) =>
            this.save(job, { collectionReadAttempts }),
          (outcome) => {
            this.save(job, {
              extensionChecks: [
                ...(job.extensionChecks || []),
                { stage, outcome },
              ],
            });
            // A long search reads hundreds of pages; give a matched extension far longer than a normal link.
            if (outcome === "selected") {
              clearTimeout(deadline);
              deadline = setTimeout(expire, 30 * 60_000);
            }
          },
        );
      const extension = await readExtension(job.originalUrl, "submitted");
      if (token.stop) return;
      controller.signal.throwIfAborted();
      if (extension) {
        this.acceptCollection(job, extension);
        return;
      }
      // Thousands of pages take hours at the site's pace, so links are saved as they come.
      if (isWallhavenListing(job.originalUrl)) {
        clearTimeout(deadline);
        this.longListings.add(job.id);
        this.pump();
        auth = await this.sessions.argumentsFor(
          job.originalUrl,
          job.usePrivateAccount,
        );
        if (token.stop) return;
        const listed = await listWallhaven(
          job.originalUrl,
          path.join(
            this.engine.directory,
            "..",
            `wallhaven-links-${job.id}.txt`,
          ),
          (pageUrl, onLine) =>
            (token.process = this.engine.streamLinks(
              pageUrl,
              auth!.args,
              onLine,
            )),
          (count) => this.save(job, { discoveredItems: count }),
        );
        if (token.stop) return;
        this.acceptCollection(job, listed);
        await fs.rm(
          path.join(
            this.engine.directory,
            "..",
            `wallhaven-links-${job.id}.txt`,
          ),
          { force: true },
        );
        return;
      }
      // Follow ordinary redirects before selecting a source-specific account session.
      let url = job.originalUrl;
      try {
        const { url: destination, ok } = await headFollowingRedirects(
          url,
          AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]),
        );
        // Do not mistake an unauthenticated redirect to a login page for the video host.
        if (
          ok &&
          !/\/(?:login|signin|sign-in|auth)(?:\/|$)/i.test(
            new URL(destination).pathname,
          )
        )
          url = destination;
      } catch {
        /* The extractor can handle hosts rejecting HEAD. */
      }
      if (token.stop) return;
      controller.signal.throwIfAborted();
      if (url !== job.originalUrl) {
        const redirectedExtension = await readExtension(url, "redirect");
        if (token.stop) return;
        controller.signal.throwIfAborted();
        if (redirectedExtension) {
          this.acceptCollection(job, redirectedExtension);
          return;
        }
      }
      // Whole profiles skip listing: gallery-dl downloads them directly.
      const account = instagramProfile(url) ?? redditFeed(url);
      if (account) {
        this.save(job, {
          title: `${account} ${/^reddit_/.test(account) ? "posts" : "profile"}`,
          galleryFolder: account,
          source: domainOf(url),
          resolvedUrl: url,
          mediaKey: `GalleryDL:${url}`,
          linkType: "profile",
          status:
            (this.autoFor(domainOf(url)) && !job.holdForReview) ||
            job.startRequested
              ? "queued"
              : "review",
          startRequested: false,
          error: undefined,
          failureStage: undefined,
          retryAt: undefined,
        });
        return;
      }
      // Neither engine reads a group's media tab; a hidden window with the saved sign-in lists it.
      if (isFacebookGroupMedia(url)) {
        const accounts = this.sessions.browserSessionFor(
          url,
          job.usePrivateAccount,
        );
        if (!accounts)
          throw new Error(
            "Facebook group media needs the built-in browser sign-in. Log in to facebook.com in Settings → Sites & sign-ins, then retry.",
          );
        clearTimeout(deadline);
        deadline = setTimeout(expire, 10 * 60_000);
        const listed = await readFacebookGroupMedia(
          url,
          accounts,
          controller.signal,
        );
        if (token.stop) return;
        this.acceptCollection(job, listed);
        return;
      }
      let gallery: Partial<Job> | undefined;
      let galleryError: unknown;
      try {
        gallery = await imageGalleryMetadata(url, controller.signal);
      } catch (error) {
        if (controller.signal.aborted) throw error;
        // This reader makes unauthenticated requests. Its failure must not
        // prevent the external engines from trying the user's saved session.
        galleryError = error;
      }
      if (token.stop) return;
      if (gallery) {
        this.acceptCollection(job, gallery);
        return;
      }
      if (this.privateLinks.has(job.originalUrl) && !job.usePrivateAccount)
        this.save(job, { usePrivateAccount: true });
      // A check already made for this link and sign-in is reused until its download finishes.
      const cachedCheck = this.checkCache.get(
        this.checkKey(job, job.originalUrl),
      );
      if (cachedCheck) return this.finishCheck(job, { ...cachedCheck }, url);
      job.resolvedUrl = url;
      auth = await this.sessions.argumentsFor(url, job.usePrivateAccount);
      if (token.stop) return;
      controller.signal.throwIfAborted();
      // Reddit blocks yt-dlp (HTTP 403) and counts the attempt against its small
      // request budget; gallery-dl reads every Reddit post, videos included.
      const skipVideoEngine = /(^|\.)(reddit\.com|redd\.it)$/i.test(
        domainOf(url),
      );
      token.process = skipVideoEngine
        ? undefined
        : this.engine.probe(url, auth.args);
      const result = token.process
        ? await token.process.done
        : { code: 1, stdout: "", stderr: "", timedOut: false };
      if (token.process) this.countRequests(job);
      if (token.stop) return;
      controller.signal.throwIfAborted();
      if (result.timedOut) throw new Error("DRIFTFETCH_TIMEOUT");
      let extractionError: unknown = galleryError || result.stderr;
      // A story link to a photo story makes yt-dlp print null (it lists videos only).
      const info = result.code === 0 ? JSON.parse(result.stdout) : undefined;
      let metadata = info ? metadataJob(info, url) : undefined;
      // yt-dlp only extracts video: image posts fail outright and Instagram
      // carousels lose their photos, so ask gallery-dl for every item.
      if (
        !metadata ||
        (metadata.status === "collection" &&
          /(^|\.)instagram\.com$/i.test(domainOf(url)))
      ) {
        // Ordinary sites that rate limit a listing are best left to gallery-dl, which waits the
        // announced time and carries on; restarting from scratch only trips the limit again.
        // Accounts that can be flagged (Instagram and the like) still stop at the first announced wait.
        const careful = isProtectedSource(domainOf(url));
        token.process = this.engine.listImages(
          url,
          auth.args,
          sourceLimits(this.settings, domainOf(url)).requestDelaySec,
          careful ? 120_000 : 30 * 60_000,
        );
        if (careful) stopOnRateLimit(token.process);
        else {
          clearTimeout(deadline);
          deadline = setTimeout(expire, 30.5 * 60_000);
        }
        const listed = await token.process?.done;
        // The listing is a request to the account too, so it counts against today's limit.
        if (listed) this.countRequests(job);
        if (token.stop) return;
        controller.signal.throwIfAborted();
        // The source announced a wait: fail now so the job retries after it,
        // instead of sitting in the engine until the lookup deadline.
        if (listed?.code && rateLimitWait(listed.stderr) !== undefined)
          throw new Error(listed.stderr);
        if (listed?.timedOut)
          throw new Error(
            /rate limit|\b429\b/i.test(listed.stderr)
              ? listed.stderr
              : "DRIFTFETCH_TIMEOUT",
          );
        // A recognized image source can fail on access even though yt-dlp
        // only reports an unsupported URL. Keep the relevant engine's error.
        if (
          listed?.code &&
          listed.stderr &&
          !/unsupported url/i.test(listed.stderr)
        )
          extractionError = listed.stderr;
        const media =
          listed?.code === 0
            ? galleryDlMetadata(listed.stdout, url)
            : undefined;
        if (
          media &&
          (media.entries?.length || 0) > (metadata?.entries?.length || 0)
        )
          metadata = media;
        // gallery-dl only warns when the post or its media were removed.
        if (!media && /: deleted\s*$|\bremoved\b/im.test(listed?.stderr || ""))
          extractionError = new Error("DRIFTFETCH_REMOVED");
        // A post that only links elsewhere (RedGIFs, Imgur, ...) makes gallery-dl
        // hand the link on instead of listing files. One link is looked up at its
        // own site; several become a list to choose from.
        const linked =
          !metadata && listed?.code === 0 ? galleryDlLinks(listed.stdout) : [];
        if (linked.length === 1) {
          const target = linked[0];
          const targetAuth = await this.sessions.argumentsFor(target);
          token.process = this.engine.probe(target, targetAuth.args);
          const probed = await token.process.done;
          this.countRequests(job);
          await targetAuth.cleanup().catch(() => {});
          if (token.stop) return;
          controller.signal.throwIfAborted();
          if (probed.timedOut) throw new Error("DRIFTFETCH_TIMEOUT");
          const info =
            probed.code === 0 ? JSON.parse(probed.stdout) : undefined;
          if (info) metadata = metadataJob(info, target);
          else extractionError = probed.stderr;
        } else if (linked.length > 1)
          metadata = {
            title: `Links in ${domainOf(url)} post`,
            source: domainOf(url),
            resolvedUrl: url,
            status: "collection",
            linkType: "collection",
            entries: linked.slice(0, 100).map((link, index) => ({
              id: String(index),
              title: link,
              url: link,
            })),
            collectionLimited: linked.length > 100,
          };
        // gallery-dl read the link without error but listed nothing, while yt-dlp asked for a
        // login. That does not prove the sign-in is bad (expired stories, a changed site and a
        // stale engine look the same), so don't blame the sign-in alone.
        if (
          !metadata &&
          listed?.code === 0 &&
          !listed.timedOut &&
          /log.?in|sign.?in|cookies|authentication/i.test(
            String(extractionError),
          )
        )
          extractionError = new Error("DRIFTFETCH_NOTHING_READ");
      }
      if (!metadata)
        throw extractionError instanceof Error
          ? extractionError
          : new Error(String(extractionError));
      if (metadata.status !== "collection")
        this.checkCache.set(this.checkKey(job, job.originalUrl), {
          ...metadata,
        });
      this.finishCheck(job, metadata, url);
    } catch (err) {
      if (!token.stop)
        this.fail(
          job,
          expired ? new Error("DRIFTFETCH_TIMEOUT") : err,
          "extraction",
        );
    } finally {
      clearTimeout(deadline);
      await auth?.cleanup().catch(() => {});
    }
  }
  /** Saves a finished link check to the job: a collection's entries, or the file metadata that queues it. */
  private finishCheck(job: Job, metadata: Partial<Job>, url: string) {
    metadata.formatsCheckedAt = Date.now();
    metadata.checkedEngineVersion = this.engine.info.version;
    if (domainOf(job.originalUrl) !== domainOf(metadata.resolvedUrl || url))
      metadata.linkType = "redirect";
    if (metadata.status === "collection") {
      this.acceptCollection(job, metadata);
      return;
    }
    const duplicate = this.jobs.find(
      (j) =>
        j.id !== job.id &&
        j.mediaKey === metadata.mediaKey &&
        !["cancelled", "duplicate", "failed"].includes(j.status),
    );
    this.save(job, {
      ...metadata,
      ...(job.entryTitle ? { title: job.entryTitle } : {}),
      status:
        duplicate && !job.force
          ? "duplicate"
          : (this.autoFor(metadata.source) && !job.holdForReview) ||
              job.startRequested
            ? "queued"
            : "review",
      startRequested: false,
      duplicateOf: duplicate?.id,
      error: undefined,
      failureStage: undefined,
      retryAt: undefined,
    });
  }
  private async download(job: Job, token: Token) {
    let auth: Awaited<ReturnType<Sessions["argumentsFor"]>> | undefined;
    const savedPaths = new Map<string, string>();
    const expectedFiles = job.imageUrls?.length
      ? new Set(job.imageUrls).size
      : undefined;
    try {
      if (
        !this.engine.info.ffmpegAvailable &&
        !job.imageUrls?.length &&
        !job.imageSearch
      )
        throw new Error("FFmpeg unavailable");
      const rule = this.sourceRule(job.source);
      if (!job.targetDir)
        Object.assign(
          job,
          outputLocation(job, {
            ...this.settings,
            downloadDir: rule?.downloadDir || this.settings.downloadDir,
          }),
          {
            qualityLimit: rule?.quality || this.settings.quality,
          },
        );
      await fs.mkdir(job.targetDir!, { recursive: true });
      const [disk, directory] = await Promise.all([
        fs.statfs(job.targetDir!),
        fs.stat(job.targetDir!),
      ]);
      if (token.stop) return;
      const needed = requiredSpace(job);
      const reserved = [...this.reservations.values()]
        .filter((r) => r.disk === directory.dev)
        .reduce((sum, r) => sum + r.bytes, 0);
      if (disk.bavail * disk.bsize - reserved < needed)
        throw new Error("DRIFTFETCH_LOW_SPACE");
      this.reservations.set(job.id, { disk: directory.dev, bytes: needed });
      const sourceUrl = job.resolvedUrl || job.originalUrl;
      if (
        job.extensionId &&
        !this.extensions
          ?.list()
          .some((e) => e.id === job.extensionId && e.enabled)
      )
        throw new Error("DRIFTFETCH_EXTENSION_REQUIRED");
      auth = await this.sessions.argumentsFor(sourceUrl, job.usePrivateAccount);
      if (job.imageSearch && this.extensions) {
        const hidden = await hideSecretOptions(
          await this.extensions.galleryArguments(sourceUrl, (domain, fields) =>
            this.sessions.credentialsFor(domain, fields),
          ),
        );
        auth.args.push(...hidden.args);
        const cleanup = auth.cleanup;
        auth.cleanup = async () => {
          await cleanup();
          await hidden.cleanup();
        };
      }
      if (token.stop) return;
      if (!scheduleAllows(this.settings)) {
        this.save(job, { scheduleHeld: true });
        return;
      }
      // A stopped gallery-dl run resumes after the files it already saved, so it
      // does not ask the site about each of them again (see Engine.download).
      // Not profiles: gallery-dl applies the range to each part (posts, reels,
      // stories) separately, and their download archive already skips saved items.
      const resumeFrom =
        job.mediaKey?.startsWith("GalleryDL:") &&
        !job.galleryRange &&
        job.linkType !== "profile"
          ? job.filesSaved || 0
          : 0;
      // A retry of only a profile's failed parts adds to what is already saved.
      const earlierBytes = job.partialFailure?.parts.length
        ? job.totalBytes || 0
        : 0;
      this.save(job, {
        status: "downloading",
        speedLimitKiB: rule?.speedLimitKiB ?? this.settings.speedLimitKiB,
        fragmentConcurrency:
          rule?.fragmentConcurrency ?? this.settings.fragmentConcurrency,
        requestDelaySec: sourceLimits(this.settings, job.source)
          .requestDelaySec,
        includeStories: this.settings.instagramStories,
        // A partial retry asks for only its failed parts, so it reads them in full.
        stopAtSaved: job.partialFailure?.parts.length
          ? false
          : this.syncedBefore(job),
        scheduleHeld: false,
        retryAt: undefined,
        error: undefined,
        failureStage: undefined,
        failureCode: undefined,
        speed: undefined,
        eta: undefined,
        expectedFiles,
        verifiedFiles: undefined,
        missingFiles: undefined,
        ...(job.linkType === "profile" ||
        job.imageSearch ||
        job.imageUrls?.length
          ? { filePath: undefined, filesSaved: resumeFrom }
          : {}),
      });
      token.process = this.engine.download(job, auth.args, (line) => {
        if (token.stop) return;
        try {
          if (line.startsWith("DRIFTFETCH_PROGRESS:")) {
            const p = JSON.parse(line.slice("DRIFTFETCH_PROGRESS:".length));
            const downloaded = Number(p.downloaded_bytes) || 0;
            const total = Number(p.total_bytes || p.total_bytes_estimate) || 0;
            const status =
              p.status === "finished" ? "processing" : "downloading";
            // Progress is rewritten twice a second; persist it every 5 s at most.
            const persist =
              status !== job.status ||
              Date.now() - (this.persistedAt.get(job) ?? 0) >= 5000;
            this.save(
              job,
              {
                status,
                downloadedBytes: downloaded,
                totalBytes: total || undefined,
                // An image list shows files saved out of files chosen, below.
                progress: expectedFiles
                  ? job.progress
                  : total
                    ? Math.min(99.9, (downloaded / total) * 100)
                    : 0,
                speed: Number(p.speed) || undefined,
                eta: Number(p.eta) || undefined,
              },
              persist,
            );
          } else if (line.startsWith("DRIFTFETCH_FILE:")) {
            const reported = reportedDownloadFile(
              JSON.parse(line.slice("DRIFTFETCH_FILE:".length)),
              job.targetDir!,
            );
            if (reported) {
              savedPaths.set(reported.key, reported.file);
              // Writing a long link list after every file would take longer than
              // the file. A restart finds saved files again, so 5 s is enough.
              const persist =
                (expectedFiles ?? 0) <= largeList ||
                Date.now() - (this.persistedAt.get(job) ?? 0) >= 5000;
              const patch = {
                filePath: reported.file,
                filesSaved: resumeFrom + savedPaths.size,
                ...(expectedFiles && {
                  progress: Math.min(
                    99.9,
                    ((resumeFrom + savedPaths.size) / expectedFiles) * 100,
                  ),
                }),
              };
              this.save(job, patch, persist);
            }
          } else if (line.startsWith("DRIFTFETCH_FORMAT_ID:")) {
            const formatId = JSON.parse(
              line.slice("DRIFTFETCH_FORMAT_ID:".length),
            );
            if (typeof formatId === "string")
              this.save(job, { actualFormatId: formatId.slice(0, 160) });
          } else if (line.startsWith("DRIFTFETCH_FORMAT:")) {
            const height = JSON.parse(line.slice("DRIFTFETCH_FORMAT:".length));
            if (height) this.save(job, { quality: `${height}p` });
          }
        } catch {
          /* Non-JSON engine chatter is not exposed to the UI. */
        }
      });
      const result = await token.process.done;
      this.countRequests(job, result.requests);
      if (token.stop) return;
      if (result.timedOut) throw new Error("DRIFTFETCH_TIMEOUT");
      if (job.collectionKind === "images" || expectedFiles !== undefined) {
        this.save(job, { status: "processing" });
        let verifiedFiles = 0;
        for (const file of savedPaths.values()) {
          if (token.stop) return;
          const stat = await fs.stat(file).catch(() => null);
          if (stat?.isFile() && stat.size > 0) verifiedFiles++;
        }
        this.save(job, {
          verifiedFiles,
          missingFiles: Math.max(
            0,
            (expectedFiles ?? savedPaths.size) - verifiedFiles,
          ),
        });
        if (result.code === 0 && (job.missingFiles || 0) > 0)
          throw new Error("DRIFTFETCH_INCOMPLETE_FILES");
        if (result.code === 0 && incompleteCollection(job))
          throw new Error("DRIFTFETCH_INCOMPLETE_DISCOVERY");
      }
      const profile = job.linkType === "profile";
      // gallery-dl only warns, then finds nothing, when the account does not follow a private profile.
      if (profile && !savedPaths.size && isPrivateProfile(result.stderr))
        throw new Error("DRIFTFETCH_PRIVATE");
      // gallery-dl moves on when one part of a profile (say, reels) cannot be
      // read; what the other parts saved still counts, and Retry asks again
      // for only the failed parts. A rate limit still fails, so it waits and
      // retries on its own, and so does an account warning.
      const runErrors = [
        result.stderr,
        ...Object.values(result.partErrors ?? {}),
      ].join("\n");
      const partialFailure =
        result.code !== 0 &&
        profile &&
        // A retry of only the failed parts keeps what the earlier run saved.
        (savedPaths.size || job.partialFailure) &&
        !rateLimited(runErrors) &&
        !isAccountLocked(runErrors)
          ? partialProfileFailure(result)
          : // Other sites report no parts: a run where only single files failed
            // still read the whole profile, so it ends here instead of re-walking
            // it on every automatic retry.
            result.code !== 0 &&
              profile &&
              !result.partErrors &&
              onlyFileFailures(result.stderr) &&
              !rateLimited(result.stderr)
            ? {
                parts: [],
                error: friendlyError(result.stderr),
                filesOnly: true as const,
              }
            : undefined;
      // An archive can mean no new files, but any other engine error is still a failure.
      if (result.code !== 0 && !partialFailure) throw new Error(result.stderr);
      if (job.imageSearch && !job.filePath)
        throw new Error("DRIFTFETCH_NO_IMAGES");
      if (profile) {
        // A profile is a folder: its size is every file this run saved or found,
        // and no single file stands for it. gallery-dl reports a DASH video by its
        // .mp4 name, but yt-dlp merges it into .mkv.
        let total = earlierBytes,
          last: string | undefined;
        for (const reported of savedPaths.values()) {
          for (const file of [reported, reported.replace(/\.mp4$/i, ".mkv")]) {
            const stat = await fs.stat(file).catch(() => null);
            if (!stat?.isFile()) continue;
            total += stat.size;
            last = file;
            break;
          }
        }
        if (token.stop) return;
        this.save(job, {
          status: "completed",
          finishedAt: Date.now(),
          progress: 100,
          partialFailure,
          filePath: last,
          quality: undefined,
          totalBytes: total || undefined,
          downloadedBytes: total || undefined,
          fileMissing: false,
          retryCount: 0,
          retryAt: undefined,
          speed: undefined,
          eta: undefined,
        });
        return;
      }
      const file = job.filePath
        ? await fs.stat(job.filePath).catch(() => null)
        : null;
      if (!file?.isFile()) throw new Error("Final file missing");
      if (token.stop) return;
      this.save(job, { status: "processing" });
      let quality = "Unknown";
      try {
        token.process = this.engine.inspectFile(job.filePath!);
        const inspection = await token.process.done;
        if (inspection.code === 0)
          quality = savedFileQuality(JSON.parse(inspection.stdout));
      } catch {
        /* A missing inspector must not discard an otherwise completed download. */
      }
      if (token.stop) return;
      this.save(job, {
        status: "completed",
        finishedAt: Date.now(),
        retryCount: 0,
        retryAt: undefined,
        fileMissing: false,
        partialFailure,
        quality,
        totalBytes: file.size,
        downloadedBytes: file.size,
        progress: 100,
        speed: undefined,
        eta: undefined,
      });
    } catch (err) {
      if (!token.stop) this.fail(job, err, "download");
    } finally {
      this.reservations.delete(job.id);
      await auth?.cleanup().catch(() => {});
    }
  }
  /** Deletes yt-dlp's .part/.ytdl/fragment files for this job; the per-job name suffix keeps the match exact. */
  private async discardPartials(job: Job) {
    if (!job.targetDir) return;
    const tag = `-${job.id.slice(0, 8)}.`;
    const names = await fs.readdir(job.targetDir).catch(() => [] as string[]);
    await Promise.all(
      names
        .filter(
          (name) =>
            name.includes(tag) && /\.(?:part|ytdl)(?:-Frag\d+)?$/.test(name),
        )
        .map((name) =>
          fs
            .rm(path.join(job.targetDir!, name), { force: true })
            .catch(() => {}),
        ),
    );
  }
  async action(ids: string[], action: Action) {
    if (
      !Array.isArray(ids) ||
      ids.length > 500 ||
      ![
        "start",
        "pause",
        "cancel",
        "retry",
        "again",
        "remove",
        "next",
        "force",
      ].includes(action)
    )
      throw new Error("Invalid queue action.");
    const removedNow: Job[] = [];
    for (const id of ids) {
      const job = this.jobs.find((j) => j.id === id);
      if (!job) continue;
      if (action === "next") this.reorder(id);
      if (["pause", "cancel", "remove"].includes(action)) {
        const finishedBefore = [
          "completed",
          "duplicate",
          "collection",
        ].includes(job.status);
        this.save(job, { retryAt: undefined, scheduleHeld: false });
        const token = this.running.get(id);
        if (token)
          this.save(job, {
            status: action === "pause" ? "paused" : "cancelled",
            speed: undefined,
            eta: undefined,
          });
        if (token) {
          token.stop = true;
          token.controller?.abort();
          await token.process?.stop();
          await token.done;
        }
        // Pause keeps partial data for --continue; cancel and remove must not leave it behind.
        if (action !== "pause" && !finishedBefore)
          await this.discardPartials(job);
        if (action === "remove") {
          removedNow.push(job);
          this.jobs = this.jobs.filter((j) => j.id !== id);
          this.store.removeJob(id);
          this.changed();
        } else if (
          !["completed", "duplicate", "collection"].includes(job.status)
        )
          this.save(job, {
            status: action === "pause" ? "paused" : "cancelled",
            speed: undefined,
            eta: undefined,
          });
      } else if (action === "force") {
        // Past today's limit on purpose: the user accepts the account risk for this download.
        if (job.status === "queued")
          this.save(job, { overrideLimit: true, limitHeld: undefined });
      } else if (action === "again") {
        this.addLinks(job.originalUrl, {
          force: true,
          extra: {
            entryTitle: job.entryTitle,
            gallerySource: job.gallerySource,
            refererUrl: job.refererUrl,
          },
        });
      } else if (
        action === "start" &&
        job.status === "collection" &&
        !this.running.has(id)
      ) {
        // Search again: read the link from scratch. Clearing the old list means a failed read retries as a read.
        this.save(job, {
          status: "resolving",
          mediaKey: undefined,
          entries: undefined,
          discoveredItems: undefined,
          collectionLimited: undefined,
          error: undefined,
          retryCount: 0,
        });
      } else if (
        !this.running.has(id) &&
        (["review", "paused", "failed", "cancelled"].includes(job.status) ||
          (job.status === "completed" && job.partialFailure))
      ) {
        // Retry is the user's "keep going": lift the pause for this source.
        this.cooldowns.delete(this.accountOf(job));
        this.save(job, {
          status: job.mediaKey ? "queued" : "resolving",
          startRequested: !job.mediaKey,
          holdForReview: false,
          retryAt: undefined,
          retryCount: 0,
          scheduleHeld: false,
          error: undefined,
        });
      }
    }
    if (removedNow.length) this.undoable = { jobs: removedNow, at: Date.now() };
    this.pump();
  }
  /** The latest removed entries, restorable for a short while. */
  private undoable?: { jobs: Job[]; at: number };
  restoreRemoved(): number {
    const batch = this.undoable;
    this.undoable = undefined;
    if (!batch || Date.now() - batch.at > 30_000) return 0;
    const back = batch.jobs.filter(
      (job) => !this.jobs.some((item) => item.id === job.id),
    );
    this.jobs.push(...back);
    this.store.transaction(() =>
      back.forEach((job) => this.store.saveJob(job)),
    );
    this.changed();
    return back.length;
  }
  /** Bulk removal of jobs with no running worker: one filter, one commit, one broadcast. */
  removeIdle(ids: string[]) {
    const doomed = new Set(ids.filter((id) => !this.running.has(id)));
    if (!doomed.size) return;
    const removed = this.jobs.filter((job) => doomed.has(job.id));
    this.undoable = { jobs: removed, at: Date.now() };
    this.jobs = this.jobs.filter((job) => !doomed.has(job.id));
    this.store.removeJobs([...doomed]);
    this.changed();
    for (const job of removed)
      if (!["completed", "duplicate", "collection"].includes(job.status))
        void this.discardPartials(job);
  }
  selectCollection(id: string, ids: string[]) {
    const job = this.jobs.find((j) => j.id === id);
    if (!job || job.status !== "collection" || !Array.isArray(ids))
      throw new Error("Collection not found.");
    const available =
      job.collectionKind === "images"
        ? uniqueCollectionEntries(job.entries || [])
        : job.entries || [];
    const selectedIds = new Set(ids);
    const entries = available.filter((entry) => selectedIds.has(entry.id));
    if (!entries.length) throw new Error("Select at least one item.");
    if (job.collectionKind === "images") {
      this.save(job, {
        // The item list goes once the choice is made; the list keeps a thumbnail of the gallery.
        thumbnailUrl:
          job.thumbnailUrl ||
          available.find((entry) => entry.thumbnail)?.thumbnail,
        entries: undefined,
        // The post ID rides in the URL fragment so the file name can carry it
        // (gallery-dl indexes are not source IDs, so those are left alone).
        imageUrls: entries.map((entry) =>
          /^\d{1,20}$/.test(entry.id) && !job.mediaKey?.startsWith("GalleryDL:")
            ? entry.url.replace(/#.*$/, "") + "#" + entry.id
            : entry.url,
        ),
        selectedAll: entries.length === available.length,
        discoveredItems: available.length,
        expectedFiles: new Set(entries.map((entry) => entry.url)).size,
        verifiedFiles: undefined,
        missingFiles: undefined,
        galleryRange: job.mediaKey?.startsWith("GalleryDL:")
          ? entries.map((entry) => Number(entry.id) + 1).join(",")
          : undefined,
        status:
          this.autoFor(job.source) && !job.holdForReview ? "queued" : "review",
        error: undefined,
        failureStage: undefined,
        progress: 0,
      });
      this.pump();
      return;
    }
    let added = 0,
      duplicates = 0;
    for (const entry of entries) {
      // A bare media file has no page title or site, and often needs the
      // collection page as Referer; keep the collection's.
      const result = this.addLinks(entry.url, {
        review: !!job.holdForReview,
        extra: entry.mediaFile
          ? {
              entryTitle: entry.title,
              gallerySource: job.gallerySource || job.source,
              refererUrl: job.resolvedUrl || job.originalUrl,
            }
          : undefined,
      });
      added += result.added;
      duplicates += result.duplicates;
    }
    // Keep the collection instead of silently dropping it.
    if (!added)
      throw new Error(
        "Already downloaded or in your list. Remove the earlier copy from History to download it again.",
      );
    this.save(job, {
      entries: job.entries?.filter((e) => !selectedIds.has(e.id)),
      error: undefined,
    });
    if (!job.entries?.length) {
      this.jobs = this.jobs.filter((j) => j.id !== id);
      this.store.removeJob(id);
      this.changed();
    }
    return { added, duplicates };
  }
  /** Stops every running transfer and returns it to the queue. */
  private async stopAll() {
    await Promise.all(
      [...this.running].map(async ([id, token]) => {
        token.stop = true;
        token.controller?.abort();
        await token.process?.stop();
        await token.done;
        const job = this.jobs.find((item) => item.id === id);
        if (job && ["downloading", "processing"].includes(job.status))
          this.save(job, {
            status: "queued",
            speed: undefined,
            eta: undefined,
          });
      }),
    );
  }
  async shutdown() {
    this.stopping = true;
    clearInterval(this.timer);
    await this.stopAll();
  }
  async suspend() {
    if (this.stopping || this.sleeping) return;
    this.sleeping = true;
    await this.stopAll();
  }
  resume() {
    if (!this.sleeping || this.stopping) return;
    this.sleeping = false;
    this.pump();
  }
  get activeCount() {
    return this.running.size;
  }
}
