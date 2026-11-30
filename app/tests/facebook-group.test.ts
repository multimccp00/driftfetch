import { expect, it, vi } from "vitest";

vi.mock("electron", () => ({ BrowserWindow: class {} }));
vi.mock("../electron/sessions", () => ({ browserUserAgent: (s: string) => s }));

const { isFacebookGroupMedia, mediaEntries } =
  await import("../electron/facebook-group");

it("recognizes a group's media tab only", () => {
  expect(
    isFacebookGroupMedia("https://www.facebook.com/groups/339332553114954/media"),
  ).toBe(true);
  expect(
    isFacebookGroupMedia("https://www.facebook.com/groups/landscapes/photos/"),
  ).toBe(true);
  expect(
    isFacebookGroupMedia("https://www.facebook.com/groups/339332553114954"),
  ).toBe(false);
  expect(isFacebookGroupMedia("https://example.com/groups/1/media")).toBe(false);
});

it("lists each photo and video once as a queueable page", () => {
  const entries = mediaEntries([
    {
      href: "https://www.facebook.com/photo/?fbid=1000000000001&set=gm.5",
      src: "https://scontent.fbcdn.net/a.jpg",
    },
    { href: "https://www.facebook.com/photo.php?fbid=1000000000001" },
    { href: "/groups/339332553114954/posts/777777/" },
    { href: "https://www.facebook.com/watch/?v=2000000000002" },
    { href: "https://www.facebook.com/reel/3000000000003" },
    { href: "https://evil.example/photo/?fbid=4000000000004" },
  ]);
  expect(entries.map((e) => e.url)).toEqual([
    "https://www.facebook.com/photo/?fbid=1000000000001",
    "https://www.facebook.com/watch/?v=2000000000002",
    "https://www.facebook.com/watch/?v=3000000000003",
  ]);
  expect(entries[0].thumbnail).toBe("https://scontent.fbcdn.net/a.jpg");
});
