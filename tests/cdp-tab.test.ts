import { expect, test } from "bun:test";
import { ChromiumTab, type Refusal } from "../src/cdp-tab.ts";
import { pipeShowing } from "./helpers/fake-cdp-pipe.ts";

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

test("a sign-in screen read during an evaluation keeps Google's refusal that another tab latched", async () => {
  const refusal: Refusal = {};
  const { pipe } = pipeShowing([{ loaderId: "chat", url: "https://gemini.google.com/app" }], () => {
    // Another tab commits Google's refusal page while this call runs.
    refusal.reason = "google_sorry";
    return { loginRequired: true };
  });
  const tab = await ChromiumTab.create(pipe, { email: "fixture@example.test", refusal });
  await expect(tab.evaluate(() => 1, undefined)).rejects.toMatchObject({ message: "google_sorry", exitCode: 75 });
});
