import { CdpPipe, type ChromiumLaunch } from "./cdp-pipe.ts";
import { ChromiumTab } from "./cdp-tab.ts";
import { chromiumBinding, dedicatedDirectory } from "./chromium-settings.ts";
import { driverMain } from "./page-driver.ts";
import { checkedProfile, HostedBrowserBatch, HostedPageSession } from "./page-session.ts";
import { browserProxyFromEnv } from "./browser-proxy.ts";

// ego lite opens only a profile that 'provider login' prepared.
export type ChromiumProfile = ChromiumLaunch & { readonly requireOwned: boolean };

function launchChromium(profile: ChromiumProfile, signal: AbortSignal) {
  const { profileDir, executable, requireOwned } = profile;
  const directory = checkedProfile(() => dedicatedDirectory(profileDir, executable, { requireOwned }));
  return CdpPipe.launch({ ...profile, profileDir: directory }, signal);
}

export class ChromiumBatch extends HostedBrowserBatch<CdpPipe> {
  constructor(private readonly profile: ChromiumProfile, private readonly email: string, private readonly modeId?: string) {
    super(signal => launchChromium(profile, signal));
  }
  session() { return new ChromiumSession(this.profile, this.email, this.modeId, this.borrow); }
}

export class ChromiumSession extends HostedPageSession<CdpPipe, ChromiumTab> {
  constructor(profile: ChromiumProfile, email: string, modeId?: string, borrow?: () => Promise<CdpPipe>) {
    super(email, modeId, signal => launchChromium(profile, signal), borrow);
  }
  protected createTab(pipe: CdpPipe) {
    return ChromiumTab.create(pipe, { email: this.email, refusal: this.refusal });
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
