import { AbkitHost } from "./abkit-host.ts";
import { abkitBinding, abkitDataDirectory, type AbkitTarget } from "./abkit-settings.ts";
import { AbkitTab } from "./abkit-tab.ts";
import { driverMain } from "./page-driver.ts";
import { checkedProfile, HostedBrowserBatch, HostedPageSession } from "./page-session.ts";

function launchAbkit(target: AbkitTarget, signal: AbortSignal) {
  const dataDir = checkedProfile(() => abkitDataDirectory(target.dataDir));
  return AbkitHost.launch({ executable: target.executable, dataDir }, signal);
}

export class AbkitBatch extends HostedBrowserBatch<AbkitHost> {
  constructor(private readonly target: AbkitTarget, private readonly email: string, private readonly modeId?: string) {
    super(signal => launchAbkit(target, signal));
  }
  session() { return new AbkitSession(this.target, this.email, this.modeId, this.borrow); }
}

export class AbkitSession extends HostedPageSession<AbkitHost, AbkitTab> {
  constructor(private readonly target: AbkitTarget, email: string, modeId?: string, borrow?: () => Promise<AbkitHost>) {
    super(email, modeId, signal => launchAbkit(target, signal), borrow);
  }
  protected createTab(host: AbkitHost) {
    return AbkitTab.create(host, this.target.profile, { email: this.email, refusal: this.refusal });
  }
}

let batch: AbkitBatch | undefined;
if (import.meta.main) await driverMain(() => {
  if (batch) return batch.session();
  const env = abkitBinding.parse(process.env);
  const target = { executable: env.GEMINATION_ABKIT_BIN, dataDir: env.GEMINATION_ABKIT_DATA_DIR, profile: env.GEMINATION_ABKIT_PROFILE };
  if (process.env.GEMINATION_DRIVER_CONTROL !== "parallel-v1") {
    return new AbkitSession(target, env.GEMINATION_GOOGLE_ACCOUNT, env.GEMINATION_ASIDE_MODE_ID);
  }
  batch = new AbkitBatch(target, env.GEMINATION_GOOGLE_ACCOUNT, env.GEMINATION_ASIDE_MODE_ID);
  return batch.session();
}, async () => batch?.close());
