import { AsyncLocalStorage } from "node:async_hooks";
import { createContext, Script } from "node:vm";
import { CdpPipe, type ChromiumLaunch } from "./cdp-pipe.ts";
import { ChromiumTab, type Refusal } from "./cdp-tab.ts";
import { chromiumBinding, dedicatedDirectory } from "./chromium-settings.ts";
import { BrowserDriverError, driverMain, pageFailure, type BrowserSession, type ReplOptions } from "./page-driver.ts";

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
  constructor(private readonly launch: ChromiumLaunch, readonly email: string, readonly modeId?: string) {}
  async connect({ signal }: ReplOptions) {
    this.pipe = await CdpPipe.launch(this.launch, signal);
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
      if (this.refusal.reason) throw pageFailure(this.refusal.reason);
      return lines;
    } catch (error) {
      if (this.refusal.reason) throw pageFailure(this.refusal.reason);
      signal.throwIfAborted();
      if (error instanceof BrowserDriverError) throw error;
      throw pageFailure(error instanceof Error ? error.message : undefined);
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }
  async close() {
    try { await this.pipe?.close(); }
    finally { if (this.refusal.reason) throw pageFailure(this.refusal.reason); }
  }
}

if (import.meta.main) await driverMain(() => {
  const env = chromiumBinding.parse(process.env);
  const profileDir = dedicatedDirectory(env.GEMINATION_BROWSER_PROFILE_DIR, env.GEMINATION_CHROME_BIN, { requireOwned: env.GEMINATION_BROWSER === "ego-lite" });
  return new ChromiumSession({ executable: env.GEMINATION_CHROME_BIN, profileDir, headless: env.GEMINATION_BROWSER_HEADLESS === "1" }, env.GEMINATION_GOOGLE_ACCOUNT, env.GEMINATION_ASIDE_MODE_ID);
});
