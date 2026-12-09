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

// The shared program runs on the host, not in the web page. Only its explicit
// document functions cross the private pipe. Page consoles, dialogs and target
// data cannot produce host protocol frames. Pending cancel/finish calls get
// separate output buffers, even when their promises overlap.
export class ChromiumSession implements BrowserSession {
  readonly dedicatedProfile = true;
  private pipe?: CdpPipe;
  private readonly output = new AsyncLocalStorage<string[]>();
  private readonly refusal: Refusal = {};
  private readonly realm = createContext({ URL, setTimeout, clearTimeout, Error,
    console: { log: (line: string) => this.output.getStore()?.push(line) },
    openTab: async (url: string) => {
      if (!this.pipe || this.refusal.reason) throw pageFailure(this.refusal.reason);
      const tab = await ChromiumTab.create(this.pipe, { email: this.email, refusal: this.refusal });
      await tab.navigate(url);
      return tab;
    },
    closeTab: (tab: ChromiumTab) => tab.close(), snapshot: (tab: ChromiumTab) => tab.snapshot(),
  });
  constructor(private readonly profile: ChromiumProfile, readonly email: string, readonly modeId?: string) {}
  // The check runs within the driver's deadline: on Windows it reads every
  // entry of the profile.
  async connect({ signal }: ReplOptions) {
    this.pipe = await CdpPipe.launch({ ...this.profile, profileDir: checkedProfile(this.profile) }, signal);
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
    try { await this.pipe?.close(); }
    finally { this.throwIfRefused(); }
  }
}

if (import.meta.main) await driverMain(() => {
  const env = chromiumBinding.parse(process.env);
  return new ChromiumSession({
    executable: env.GEMINATION_CHROME_BIN, profileDir: env.GEMINATION_BROWSER_PROFILE_DIR,
    headless: env.GEMINATION_BROWSER_HEADLESS === "1", requireOwned: env.GEMINATION_BROWSER === "ego-lite",
    proxy: browserProxyFromEnv(env),
  }, env.GEMINATION_GOOGLE_ACCOUNT, env.GEMINATION_ASIDE_MODE_ID);
});
