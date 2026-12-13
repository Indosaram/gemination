import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import { AbkitHost } from "./abkit-host.ts";
import { abkitDataDirectory, type AbkitTarget } from "./abkit-settings.ts";
import { browserEnvironment } from "./aside-environment.ts";
import { ProviderError } from "./provider-release.ts";

// ABView, beside the host on macOS, shows a presented block in a window and
// sends what the user does there as one JSON object a line (its viewer.md).
const viewerMessage = z.union([
  z.object({ ready: z.object({ mach: z.string().min(1) }) }),
  z.object({ input: z.object({ block: z.number(), events: z.array(z.unknown()) }) }),
  z.object({ closed: z.object({ block: z.number() }) }),
  z.object({ ended: z.object({ block: z.number() }) }),
]);
const opened = z.object({ block: z.number().int().positive() });

// The owner signs into one profile by hand in an ABView window, at Google's
// sign-in page with the account's address filled in, and closes the window
// when Gemini opens. Gemination types nothing into the page and logs nothing
// of what the user does there.
export async function openAbkitLogin(target: AbkitTarget, email: string): Promise<void> {
  if (process.platform !== "darwin") throw new ProviderError("The ABKit sign-in window (ABView) is available only on macOS.");
  if (process.env.CI === "1" || process.env.CI === "true" || process.env.GEMINATION_NO_OPEN === "1") {
    throw new ProviderError("An ABKit login needs an interactive desktop; disable CI/GEMINATION_NO_OPEN for this command.");
  }
  const dataDir = abkitDataDirectory(target.dataDir);
  let viewerPath: string;
  try { viewerPath = join(dirname(realpathSync(target.executable)), "ABView"); }
  catch { throw new ProviderError("Cannot find the ABKit host. Reinstall ABKit."); }
  if (!existsSync(viewerPath)) throw new ProviderError("This ABKit has no ABView window. Update ABKit.");
  // A signal, a viewer that cannot start or dies before its window shows, or
  // a window that never opens ends the login; cleanup always runs.
  const stop = new AbortController();
  const failed = Promise.withResolvers<never>();
  failed.promise.catch(() => {});
  const fail = (error: ProviderError) => {
    stop.abort(error);
    failed.reject(error);
  };
  const cancel = () => fail(new ProviderError("ABKit login cancelled."));
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  const ready = Promise.withResolvers<string>();
  const done = Promise.withResolvers<void>();
  let host: AbkitHost | undefined;
  let block: number | undefined;
  let shown = false;
  const viewer = spawn(viewerPath, [], { env: browserEnvironment(), stdio: ["pipe", "pipe", "ignore"] });
  viewer.once("error", () => fail(new ProviderError("Cannot start the ABKit window (ABView).")));
  viewer.stdin!.on("error", () => fail(new ProviderError("The ABKit window closed before it opened.")));
  viewer.once("exit", () => {
    if (shown) done.resolve();
    else fail(new ProviderError("The ABKit window closed before it opened."));
  });
  createInterface({ input: viewer.stdout! }).on("line", line => {
    let parsed: z.infer<typeof viewerMessage>;
    try { parsed = viewerMessage.parse(JSON.parse(line)); } catch { return; }
    if ("ready" in parsed) ready.resolve(parsed.ready.mach);
    else if ("input" in parsed) {
      if (host && parsed.input.block === block) void host.call("input", { block, events: parsed.input.events, live: true }).catch(() => {});
    } else if (("closed" in parsed ? parsed.closed.block : parsed.ended.block) === block) done.resolve();
  });
  try {
    // The system clipboard lets the user paste from a password manager.
    host = await AbkitHost.launch({ executable: target.executable, dataDir }, stop.signal, { clipboard: "system" });
    const page = host;
    const url = "https://accounts.google.com/ServiceLogin?continue=" + encodeURIComponent("https://gemini.google.com/app") + "&Email=" + encodeURIComponent(email);
    ({ block } = opened.parse(await Promise.race([page.call("open", { url, width: 900, height: 720, scale: 2, profile: target.profile }), failed.promise])));
    const opening = setTimeout(() => fail(new ProviderError("The ABKit window did not open.")), 30_000);
    const mach = await Promise.race([ready.promise, failed.promise]).finally(() => clearTimeout(opening));
    viewer.stdin!.write(JSON.stringify({ show: { block, title: `Gemination ABKit login: ${email}`, scale: 2 } }) + "\n");
    await Promise.race([page.call("present", { block, to: { mach } }), failed.promise]);
    shown = true;
    console.log(`Sign into ${email} in the ABKit window, then close the window once Gemini opens.`);
    await Promise.race([done.promise, failed.promise]);
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
    viewer.stdin?.end();
    await host?.close();
  }
}
