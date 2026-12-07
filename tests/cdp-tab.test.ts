import { expect, test } from "bun:test";
import type { CdpPipe } from "../src/cdp-pipe.ts";
import { ChromiumTab } from "../src/cdp-tab.ts";

type Frame = { readonly loaderId: string; readonly url: string };

// Answers as Chromium does: Page.navigate replies once the response arrives,
// so the frame tree can still show the replaced document's loader.
function pipeShowing(frames: Frame[]) {
  const sent: string[] = [];
  const pipe = {
    async send(method: string) {
      sent.push(method);
      if (method === "Target.createTarget") return { targetId: "target" };
      if (method === "Target.attachToTarget") return { sessionId: "session" };
      if (method === "Page.navigate") return { frameId: "frame", loaderId: "committed" };
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "frame", ...frames.shift() } } };
      return {};
    },
    on: () => () => {},
  };
  return { pipe: pipe as unknown as CdpPipe, reads: () => sent.filter(method => method === "Page.getFrameTree").length };
}

test("a Chromium navigation returns once the main frame shows the document it committed", async () => {
  const blank = { loaderId: "blank", url: "about:blank" };
  const { pipe, reads } = pipeShowing([blank, blank, blank, blank, { loaderId: "committed", url: "https://gemini.google.com/app" }]);
  const tab = await ChromiumTab.create(pipe, { email: "fixture@example.test", refusal: {} });
  await tab.navigate("https://gemini.google.com/app");
  // One read when the tab opens, one before navigating, two before the commit and one after it.
  expect({ url: tab.url(), reads: reads() }).toEqual({ url: "https://gemini.google.com/app", reads: 5 });
});

test("a Chromium navigation that commits Google's refusal page stops the request", async () => {
  const blank = { loaderId: "blank", url: "about:blank" };
  const { pipe } = pipeShowing([blank, blank, { loaderId: "committed", url: "https://www.google.com/sorry/index?continue=x" }]);
  const refusal = {};
  const tab = await ChromiumTab.create(pipe, { email: "fixture@example.test", refusal });
  await expect(tab.navigate("https://gemini.google.com/app")).rejects.toThrow("google_sorry");
  expect(refusal).toEqual({ reason: "google_sorry" });
});
