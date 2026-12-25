import { join } from "node:path";
import { makeMockCli } from "./mock-cli.ts";

export interface FakeHostPlan {
  /** Protocol revision the welcome reports. */
  readonly revision?: number;
  /** Where a goto commits; the requested URL when absent. */
  readonly commit?: string;
  /** Addresses a goto passes through (url events) before it commits, as server redirects do. */
  readonly hops?: readonly string[];
  /** Also reports an event the tab does not read, with a url that is no string, in the commit's batch. */
  readonly noise?: boolean;
  /** Addresses the page moves to after the commit (url events, no commit): its own changes or navigations it starts. */
  readonly after?: readonly string[];
  /** Reports the goto's commit without its url, which ABHost's events.md always includes. */
  readonly bareCommit?: boolean;
  /** Hold the navigation until the caller closes the tab. */
  readonly holdCommit?: boolean;
  /** Commit a document, then report its terminal event in a separate batch. */
  readonly finishAfterCommit?: "failed" | "loaded";
  /** Drop a navigation event before delivering the commit. */
  readonly dropped?: boolean;
  /** The wrapper's answer to every eval, or an ABHost error kind and message. */
  readonly eval?: { readonly ok: unknown } | { readonly error: { readonly kind: string; readonly message: string } };
}

export interface FakeHostReport {
  readonly argv: string[];
  readonly requests: { readonly op: string; readonly [field: string]: unknown }[];
}

// An ABHost stand-in speaking its framed protocol on standard streams: each
// frame is a 4-byte little-endian length and UTF-8 JSON. It reports its
// arguments and every browser request when its input ends, as ABHost exits
// once standard input ends.
export function makeFakeAbHost(dir: string, plan: FakeHostPlan = {}): { readonly executable: string; readonly report: string } {
  const report = join(dir, "abhost-report.json");
  const executable = makeMockCli(dir, "ABHost", `
    const { writeFileSync } = require("node:fs");
    const plan = ${JSON.stringify(plan)};
    const requests = [];
    const blocks = new Map();
    let seq = 0, nextBlock = 1, input = Buffer.alloc(0);
    function send(value) {
      const payload = Buffer.from(JSON.stringify(value));
      const header = Buffer.alloc(4);
      header.writeUInt32LE(payload.length, 0);
      process.stdout.write(Buffer.concat([header, payload]));
    }
    function deliver(block) {
      const waiter = block.waiter;
      if (!waiter) return;
      const events = block.events.filter(event => event.seq > waiter.after);
      if (!events.length) return;
      block.waiter = undefined;
      send({ id: waiter.id, browser: { ok: { events, next: seq + 1, dropped: block.dropped ?? 0 } } });
    }
    function push(block, event) {
      block.events.push({ ...event, seq: ++seq });
      deliver(block);
    }
    function handle(frame) {
      if (frame.hello) return send({ welcome: { ops: ["browser", "dom", "console", "network"], revision: plan.revision ?? 2 } });
      const { id, browser } = frame;
      const { op, ...fields } = browser;
      requests.push({ op, ...fields });
      const reply = ok => send({ id, browser: { ok } });
      const fail = (kind, message) => send({ id, browser: { error: { kind, message } } });
      const block = blocks.get(fields.block);
      if (op === "open") {
        const created = { id: nextBlock++, url: fields.url ?? "about:blank", events: [] };
        blocks.set(created.id, created);
        reply({ block: created.id, url: created.url });
        push(created, { type: "committed", url: created.url });
        push(created, { type: "loaded", url: created.url });
        return;
      }
      if (!block) return fail("not_found", "no browser block " + fields.block);
      if (op === "goto") {
        // As ABHost does, goto answers before the load: url events name the
        // target and each redirect, then the document commits.
        reply({});
        if (plan.holdCommit) {
          block.loading = true;
          block.reportLoading?.({ loading: true });
          return;
        }
        if (plan.dropped) block.dropped = 1;
        push(block, { type: "progress", value: 0.1 });
        for (const url of [fields.url, ...(plan.hops ?? [])]) push(block, { type: "url", url });
        block.url = plan.commit ?? fields.url;
        if (plan.noise) push(block, { type: "console", level: "log", text: "x", url: null, line: 0 });
        push(block, { type: "url", url: block.url });
        push(block, plan.bareCommit ? { type: "committed" } : { type: "committed", url: block.url });
        for (const url of plan.after ?? []) push(block, { type: "url", url });
        if (plan.finishAfterCommit) {
          block.loading = true;
          setTimeout(() => {
            block.loading = false;
            push(block, { type: plan.finishAfterCommit, url: block.url });
          }, 75);
        } else push(block, { type: "loaded", url: block.url });
      } else if (op === "events") {
        if (block.waiter) send({ id: block.waiter.id, browser: { ok: { events: [], next: seq + 1, dropped: 0 } } });
        block.waiter = fields.wait ? { id, after: fields.after ?? 0 } : undefined;
        if (!fields.wait) reply({ events: block.events.filter(event => event.seq > (fields.after ?? 0)), next: seq + 1, dropped: 0 });
        else deliver(block);
      } else if (op === "eval") {
        if (block.loading) return fail("failed", "document unavailable");
        const answer = plan.eval ?? { ok: { value: null } };
        if ("error" in answer) fail(answer.error.kind, answer.error.message);
        else reply(answer.ok);
      } else if (op === "state") {
        if (plan.holdCommit && !block.loading) block.reportLoading = reply;
        else reply({ url: block.url, title: "", loading: !!block.loading, responsive: true });
      } else if (op === "close") {
        if (plan.holdCommit) push(block, { type: "progress", value: 0.5 });
        blocks.delete(block.id);
        if (block.waiter) send({ id: block.waiter.id, browser: { error: { kind: "not_found", message: "closed" } } });
        reply({});
      } else fail("unsupported", op);
    }
    process.stdin.on("data", chunk => {
      input = Buffer.concat([input, chunk]);
      while (input.length >= 4) {
        const length = input.readUInt32LE(0);
        if (input.length < 4 + length) break;
        handle(JSON.parse(input.subarray(4, 4 + length).toString("utf8")));
        input = input.subarray(4 + length);
      }
    });
    process.stdin.on("end", () => {
      writeFileSync(${JSON.stringify(report)}, JSON.stringify({ argv: process.argv.slice(2), requests }));
      process.exit(0);
    });
  `);
  return { executable, report };
}
