import type { CdpPipe } from "../../src/cdp-pipe.ts";

export type Frame = { readonly loaderId: string; readonly url: string };

// Answers as Chromium does: Page.navigate replies once the response arrives,
// so the frame tree can still show the replaced document's loader. Each call
// in the page returns what `answer` gives, shaped as ChromiumTab's wrapper
// returns it.
export function pipeShowing(frames: Frame[], answer: () => unknown = () => ({})) {
  const sent: string[] = [];
  const pipe = {
    async send(method: string) {
      sent.push(method);
      if (method === "Target.createTarget") return { targetId: "target" };
      if (method === "Target.attachToTarget") return { sessionId: "session" };
      if (method === "Page.navigate") return { frameId: "frame", loaderId: "committed" };
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "frame", ...frames.shift() } } };
      if (method === "Page.createIsolatedWorld") return { executionContextId: 1 };
      if (method === "Runtime.callFunctionOn") return { result: { value: answer() } };
      return {};
    },
    on: () => () => {},
    async close() {},
  };
  return { pipe: pipe as unknown as CdpPipe, reads: () => sent.filter(method => method === "Page.getFrameTree").length };
}
