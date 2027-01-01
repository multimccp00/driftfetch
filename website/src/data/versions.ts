// Newest first. To publish a release: add an entry here, and bump `version` in site.ts.
// Old entries stay so people can still get an earlier build; the files live in the GitHub release for that tag.
export type Release = { version: string; date?: string; notes: string[] };

export const releases: Release[] = [
  {
    version: "0.10.29",
    notes: [
      "A private profile your account does not follow now says so, instead of asking you to sign in again.",
    ],
  },
  {
    version: "0.10.28",
    notes: [
      "The Downloads list shows running downloads first and puts anything waiting for a site's limit at the bottom. Everything else keeps your queue order.",
    ],
  },
  {
    version: "0.10.27",
    notes: [
      "Downloading a chosen list of Wallhaven images works again. It could show Downloading for hours without saving a file, and the images now arrive much faster.",
      "A downloading or paused list shows how many of its files are saved, such as 12 of 697, beside the percentage.",
    ],
  },
  {
    version: "0.10.26",
    notes: [
      "Very large galleries no longer slow the app to a crawl while they wait to be chosen or are downloading.",
      "A gallery can now hold up to 250,000 items. It used to stop at 100,000 and leave the rest out.",
    ],
  },
  {
    version: "0.10.25",
    notes: [
      "While a very large search is being listed, its row shows how many links have been found. Before, it only said it was checking the link, which looked stuck.",
      "Listing a very large search no longer makes other links wait to be checked.",
    ],
  },
  {
    version: "0.10.24",
    notes: [
      "Very large Wallhaven searches can be listed. Before, reading one ran out of time and started over from the first page.",
      "Links are saved as they are found, so a listing that stops carries on where it left off.",
      "The chosen images download straight from that list, without reading the search again.",
    ],
  },
  {
    version: "0.10.23",
    notes: [
      "Instagram reels download again with the newest gallery-dl. Profiles had started ending as saved with gaps because their reels could not be read.",
      "Reading a new reel now takes one request instead of up to four.",
      "When Instagram suspends an account, DriftFetch says so and stops its downloads until you press Retry. Before, it reported each profile as not found and kept asking.",
      "The daily Instagram limit now counts every request. It used to miss many of them, so you may reach the limit sooner.",
      "Retry now lifts a pause right away.",
    ],
  },
  {
    version: "0.10.22",
    notes: [
      "A YouTube channel link now lists everything on the channel, Shorts included, in one list.",
      "YouTube channels and playlists are no longer cut off at 100 videos.",
    ],
  },
  {
    version: "0.10.21",
    notes: [
      "YouTube channel and playlist links no longer time out. DriftFetch lists the videos in a few seconds and lets you choose which to save.",
      "A channel's home page link now lists the channel's videos.",
    ],
  },
  {
    version: "0.10.20",
    notes: [
      "Pause all, Start all and the bulk buttons now work on lists longer than 500 items instead of failing with \"Invalid queue action\".",
      "The Failed tab has a Retry all button.",
    ],
  },
  {
    version: "0.10.19",
    notes: [
      "Facebook group media tabs (photos and videos shared in a group) can now be added. DriftFetch lists them with your built-in browser sign-in and queues each photo and video.",
      "Facebook is now a protected source, like Instagram: one download at a time, spaced out, and paused for an hour if Facebook pushes back.",
      "Instagram and Facebook each have their own daily request limit and usage meters in Settings.",
    ],
  },
  {
    version: "0.10.18",
    notes: [
      "A profile no longer uses up the daily request limit re-reading posts you already have when one file keeps failing. Only that file's page is read again, and only once.",
      "On every site, a profile where only some files could not be saved now ends as saved with gaps. The next update then reads only the newest posts.",
      "Pasting the same link again with a different share tag (such as ?igsh= or ?si=) is now recognised as a repeat without contacting the site.",
    ],
  },
  {
    version: "0.10.17",
    notes: [
      "A file a site refuses no longer shows as a sign-in problem. The row says the site refused access, and Retry is the main button.",
      "The link popup now recovers by itself if its window stops working, instead of staying blank until you restart DriftFetch.",
    ],
  },
  {
    version: "0.10.16",
    notes: [
      "A link with many files now lists all of them, not just the first 100.",
      "When a site rate limits a large listing, DriftFetch lets the download engine wait out the limit and carry on, for up to 30 minutes, instead of restarting the read.",
    ],
  },
  {
    version: "0.10.15",
    notes: [
      "Link checks: when a site answers with a rate limit, DriftFetch shows that reason right away instead of timing out after two minutes.",
    ],
  },
  {
    version: "0.10.14",
    notes: [
      "Links held by the daily Instagram limit have a Download anyway button.",
      "A failed update check now says why.",
    ],
  },
  {
    version: "0.10.13",
    notes: [
      "Image lists show real progress: files saved out of files chosen.",
    ],
  },
  {
    version: "0.10.12",
    notes: [
      "A found image list has a Search again button.",
      "Links read by an extension get 30 minutes instead of two, so long searches can finish.",
    ],
  },
  {
    version: "0.10.11",
    notes: [
      "Each installed extension has an Update button.",
    ],
  },
  {
    version: "0.10.10",
    notes: [
      "App updates install silently and reopen DriftFetch when they finish.",
      "The installer's last page offers to run DriftFetch.",
    ],
  },
  {
    version: "0.10.9",
    notes: [
      "Settings has a Check for updates button; a downloaded, verified update installs in one click.",
    ],
  },
  {
    version: "0.10.8",
    notes: [
      "Image searches with more than 5,000 results load in full, up to 100,000.",
      "A failing page no longer discards the posts already read: pages are retried and the partial list is kept.",
      "A newer extension file replaces the installed one in place.",
      "DriftFetch downloads new versions of itself at startup and checks the checksum before offering them.",
    ],
  },
  {
    version: "0.10.6",
    notes: [
      "Instagram: daily request cap, with today's count and usage bar shown per sign-in.",
      "Instagram: private profiles can be reached through a dedicated sign-in.",
      "Instagram: reels are built from the reels list; profile downloads stop at the daily limit.",
      "Profiles: a failed part keeps the files already saved, and cut-off parts resume.",
      "Fixes: the link popup shows when the window is minimized or in the tray; pasting links works while the details panel is open.",
    ],
  },
  { version: "0.9.0", notes: ["First public pre-release. Please report problems on GitHub."] },
];
