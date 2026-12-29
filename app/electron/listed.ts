import type { Job, VideoFormat } from "../src/shared";

/**
 * Item lists longer than this stay in the main process: copying a 100,000-item
 * list to the window several times a second freezes it.
 */
export const largeList = 1000;

const finished = ["completed", "cancelled", "duplicate"];
const summaries = new WeakMap<
  NonNullable<Job["entries"]>,
  { entryCount: number; videoEntries: boolean; thumbnail?: string }
>();
function summary(entries: NonNullable<Job["entries"]>) {
  let found = summaries.get(entries);
  if (!found)
    summaries.set(
      entries,
      (found = {
        entryCount: entries.length,
        videoEntries: entries.some((e) => e.title.startsWith("Video")),
        thumbnail: entries.find((e) => e.thumbnail)?.thumbnail,
      }),
    );
  return found;
}

/**
 * A job as the window's list gets it, without the bulk the list never shows.
 * The full job is fetched on demand (details panel, collection picker).
 */
export function listed(job: Job): Job {
  const done = finished.includes(job.status);
  const large = (job.entries?.length ?? 0) > largeList;
  if (!large && !job.imageUrls && !(done && (job.formats || job.entries)))
    return job;
  const copy: Job = { ...job, imageUrls: undefined };
  // qualityWarning still reads each format's id and height, so keep those.
  if (done)
    copy.formats = job.formats?.map(
      ({ id, height }) => ({ id, height }) as VideoFormat,
    );
  if (job.entries && (done || large)) {
    const { thumbnail, ...counts } = summary(job.entries);
    // The list keeps one thumbnail for a gallery whose items it does not get.
    copy.thumbnailUrl ||= thumbnail;
    copy.entries = undefined;
    if (!done) Object.assign(copy, counts);
  }
  return copy;
}
