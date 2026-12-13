import { AsyncLocalStorage } from "node:async_hooks";
import { createContext, Script } from "node:vm";
import { z } from "zod";
import { CdpPipe, type ChromiumLaunch } from "./cdp-pipe.ts";
import { ChromiumTab, type Refusal } from "./cdp-tab.ts";
import { chromiumBinding, dedicatedDirectory } from "./chromium-settings.ts";
import { BrowserDriverError, driverMain, failureFrom, pageFailure, type BrowserSession, type ReplOptions } from "./page-driver.ts";
import { ProviderError } from "./provider-release.ts";
import { browserProxyFromEnv } from "./browser-proxy.ts";

// The profile a session checks and opens. ego lite opens only a profile that
// 'provider login' prepared.
export type ChromiumProfile = ChromiumLaunch & { readonly requireOwned: boolean };
// Exit status for a refused profile; the gateway answers 503 browser_profile_refused.
const profileRefusedExit = 78;
// The page program's own confirmation of Google's refusal, such as a
// challenge in the document that no tab address shows.
const programSorry = z.object({ googleSorry: z.literal(true) });

// Each refusal names its remedy when the gateway starts. A request reports one
// code, and no browser starts.
function checkedProfile({ profileDir, executable, requireOwned }: ChromiumProfile): string {
  try {
    return dedicatedDirectory(profileDir, executable, { requireOwned });
  } catch (error) {
    if (error instanceof ProviderError) throw new BrowserDriverError("browser_profile_refused", profileRefusedExit);
    throw error;
  }
}

// Scoped to one driver process and its single validated binding. The gateway
// keeps the account lease until the pipe has closed and Chrome has flushed
// this profile. A turn's cancellation must not terminate a sibling's browser.
export class ChromiumBatch {
  private pipe?: Promise<CdpPipe>;
  private readonly lifetime = new AbortController();
  constructor(private readonly profile: ChromiumProfile, private readonly email: string, private readonly modeId?: string) {}
  session() {
    return new ChromiumSession(this.profile, this.email, this.modeId, () =>
      this.pipe ??= CdpPipe.launch({ ...this.profile, profileDir: checkedProfile(this.profile) }, this.lifetime.signal));
  }
  async close() {
    this.lifetime.abort();
    const pipe = await this.pipe?.catch(() => undefined); // A failed launch already closed its pipe.
    await pipe?.close();
  }
}

// The shared program runs on the host, not in the web page. Only its explicit
// document functions cross the private pipe. Page consoles, dialogs and target
// data cannot produce host protocol frames. Pending cancel/finish calls get
// separate output buffers, even when their promises overlap.
export class ChromiumSession implements BrowserSession {
  readonly dedicatedProfile = true;
  private pipe?: CdpPipe;
  private readonly tabs = new Set<ChromiumTab>();
  private closed = false;
  private readonly output = new AsyncLocalStorage<string[]>();
  private readonly refusal: Refusal = {};
  private readonly realm = createContext({ URL, setTimeout, clearTimeout, Error,
    console: { log: (line: string) => this.output.getStore()?.push(line) },
    openTab: async (url: string) => {
      if (!this.pipe || this.closed || this.refusal.reason) throw pageFailure(this.refusal.reason);
      const tab = await ChromiumTab.create(this.pipe, { email: this.email, refusal: this.refusal });
      if (this.closed) {
        await tab.close();
        throw pageFailure();
      }
      this.tabs.add(tab);
      await tab.navigate(url);
      return tab;
    },
    closeTab: (tab: ChromiumTab) => tab.close(), snapshot: (tab: ChromiumTab) => tab.snapshot(),
  });
  constructor(private readonly profile: ChromiumProfile, readonly email: string, readonly modeId?: string, private readonly borrow?: () => Promise<CdpPipe>) {}
  // The check runs within the driver's deadline: on Windows it reads every
  // entry of the profile.
  async connect({ signal }: ReplOptions) {
    if (!this.borrow) {
      this.pipe = await CdpPipe.launch({ ...this.profile, profileDir: checkedProfile(this.profile) }, signal);
      return;
    }
    signal.throwIfAborted();
    const stop = Promise.withResolvers<never>();
    const abort = () => stop.reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    try { this.pipe = await Promise.race([this.borrow(), stop.promise]); }
    finally { signal.removeEventListener("abort", abort); }
  }
  // A refusal that a tab latched ends the session. Google's refusal outranks a
  // sign-in screen, as in ChromiumTab: only google_sorry starts the shared
  // network cooldown.
  private throwIfRefused() {
    const { reason } = this.refusal;
    if (reason) throw pageFailure(programSorry.safeParse(this.realm.gemination).success ? "google_sorry" : reason);
  }
  async repl(code: string, { signal }: ReplOptions): Promise<string[]> {
    signal.throwIfAborted();
    const stop = Promise.withResolvers<never>();
    const abort = () => stop.reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    const lines: string[] = [];
    try {
      const script = new Script(`(async () => {\n${code}\n})()`, { filename: "gemination-page-session" });
      await Promise.race([this.output.run(lines, () => script.runInContext(this.realm)), stop.promise]);
      this.throwIfRefused();
      return lines;
    } catch (error) {
      this.throwIfRefused();
      signal.throwIfAborted();
      if (error instanceof BrowserDriverError) throw error;
      throw pageFailure(error instanceof Error ? error.message : undefined, failureFrom("repl", error));
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }
  async close() {
    this.closed = true;
    let timer: NodeJS.Timeout | undefined;
    try {
      if (!this.borrow) return await this.pipe?.close();
      // The page normally closes its own tabs. Include a failed navigation
      // that never returned a handle, without waiting on a stuck target.
      await Promise.race([
        Promise.allSettled([...this.tabs].map(tab => tab.close())),
        new Promise(resolve => { timer = setTimeout(resolve, 1_000); }),
      ]);
    } finally {
      clearTimeout(timer);
      this.throwIfRefused();
    }
  }
}

let batch: ChromiumBatch | undefined;
if (import.meta.main) await driverMain(() => {
  if (batch) return batch.session();
  const env = chromiumBinding.parse(process.env);
  const profile = {
    executable: env.GEMINATION_CHROME_BIN, profileDir: env.GEMINATION_BROWSER_PROFILE_DIR,
    headless: env.GEMINATION_BROWSER_HEADLESS === "1", requireOwned: env.GEMINATION_BROWSER === "ego-lite",
    proxy: browserProxyFromEnv(env),
  };
  if (process.env.GEMINATION_DRIVER_CONTROL !== "parallel-v1") {
    return new ChromiumSession(profile, env.GEMINATION_GOOGLE_ACCOUNT, env.GEMINATION_ASIDE_MODE_ID);
  }
  batch = new ChromiumBatch(profile, env.GEMINATION_GOOGLE_ACCOUNT, env.GEMINATION_ASIDE_MODE_ID);
  return batch.session();
}, async () => batch?.close());
