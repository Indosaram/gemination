import { saveConfig } from "./config.ts";
import type { GeminationHttpServerHandle } from "./http-server.ts";
import { openInBrowser } from "./setup-wizard.ts";
import {
  extractTailscaleEnableUrl,
  inspectTailscaleFunnelRouteAsync,
  probePublicEndpoint,
  startCloudflaredQuickTunnel,
  startTailscaleFunnel,
  type PublicProbeResult,
  type TailscaleFunnelHandle,
  type TunnelHandle,
} from "./tunnel.ts";
import { normalizeCustomPublicUrl } from "./tunnel-selector.ts";
import type { GeminationConfig, TailscaleFunnelPort, TunnelMode } from "./types.ts";

export type TunnelConnectionState = "idle" | "starting" | "connected" | "error";

export interface TunnelControllerSnapshot {
  state: TunnelConnectionState;
  mode: TunnelMode;
  publicUrl?: string;
  error?: string;
  tailscaleEnableUrl?: string;
  probeStatus?: PublicProbeResult;
}

export interface StartManagedTunnelParams {
  mode: TunnelMode;
  publicUrl?: string;
  httpsPort?: TailscaleFunnelPort;
  waitForReadyMs?: number;
  skipProbe?: boolean;
  persist?: boolean;
  openEnableUrl?: boolean;
  skipPinRotate?: boolean;
}

export interface TunnelWatchdogOptions {
  enabled?: boolean;
  probeIntervalMs?: number;
  probeTimeoutMs?: number;
  consecutiveFailureLimit?: number;
  restartCooldownMs?: number;
  degradedLogIntervalMs?: number;
}

export interface TunnelControllerDeps {
  startTailscaleFunnel?: typeof startTailscaleFunnel;
  probePublicEndpoint?: typeof probePublicEndpoint;
  inspectTailscaleFunnelRoute?: typeof inspectTailscaleFunnelRouteAsync;
  checkLocalHealthy?: (localBaseUrl: string) => Promise<boolean>;
  now?: () => number;
  logError?: (message: string) => void;
}

const DEFAULT_PROBE_INTERVAL_MS = 30_000;
const DEFAULT_PROBE_TIMEOUT_MS = 6_000;
const DEFAULT_CONSECUTIVE_FAILURE_LIMIT = 3;
const DEFAULT_RESTART_COOLDOWN_MS = 120_000;
const DEFAULT_DEGRADED_LOG_INTERVAL_MS = 10 * 60 * 1000;

function getDegradedSignature(result: PublicProbeResult): string {
  const failingIps = result.targets
    ?.filter((entry) => !entry.ok)
    .map((entry) => entry.ip);
  if (failingIps && failingIps.length > 0) {
    return `ips:${[...new Set(failingIps)].sort().join(",")}`;
  }
  return `detail:${result.detail}`;
}

async function defaultCheckLocalHealthy(localBaseUrl: string): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3_000);
  try {
    const res = await fetch(`${localBaseUrl.replace(/\/+$/, "")}/healthz`, {
      method: "GET",
      signal: controller.signal,
    });
    return res.status === 200;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export class TunnelController {
  private activeHandle: TunnelHandle | null = null;
  private activeAbortController: AbortController | null = null;
  private transition: Promise<TunnelControllerSnapshot> = Promise.resolve({
    state: "idle",
    mode: "none",
  });
  private epoch = 0;
  private snapshot: TunnelControllerSnapshot;
  private probeTimer: ReturnType<typeof setInterval> | null = null;
  private probeInFlight = false;
  private consecutiveProbeFailures = 0;
  private lastRestartAt = 0;
  private degradedLogState: {
    signature: string;
    lastLoggedAt: number;
  } | null = null;
  private readonly startTailscale: typeof startTailscaleFunnel;
  private readonly probeEndpoint: typeof probePublicEndpoint;
  private readonly inspectFunnelRoute: typeof inspectTailscaleFunnelRouteAsync;
  private readonly checkLocalHealthy: (localBaseUrl: string) => Promise<boolean>;
  private readonly now: () => number;
  private readonly logError: (message: string) => void;

  constructor(
    private readonly options: {
      config: GeminationConfig;
      configDir: string;
      serverHandle: GeminationHttpServerHandle;
      watchdog?: TunnelWatchdogOptions;
      deps?: TunnelControllerDeps;
      onPersistConfig?: () => void;
      onStateChange?: (snap: TunnelControllerSnapshot) => void;
    },
  ) {
    this.snapshot = {
      state: "idle",
      mode: options.config.tunnelMode ?? (options.config.publicUrl ? "custom" : "none"),
      publicUrl: options.config.publicUrl,
    };
    this.startTailscale = options.deps?.startTailscaleFunnel ?? startTailscaleFunnel;
    this.probeEndpoint = options.deps?.probePublicEndpoint ?? probePublicEndpoint;
    this.inspectFunnelRoute = options.deps?.inspectTailscaleFunnelRoute ?? inspectTailscaleFunnelRouteAsync;
    this.checkLocalHealthy = options.deps?.checkLocalHealthy ?? defaultCheckLocalHealthy;
    this.now = options.deps?.now ?? Date.now;
    this.logError = options.deps?.logError ?? ((message: string) => console.error(message));
  }

  private clearWatchdogTimer(): void {
    if (this.probeTimer) {
      clearInterval(this.probeTimer);
      this.probeTimer = null;
    }
    this.probeInFlight = false;
    this.degradedLogState = null;
  }

  private startTailscaleWatchdog(
    handle: TailscaleFunnelHandle,
    httpsPort: TailscaleFunnelPort,
    myEpoch: number,
  ): void {
    if (!this.options.watchdog?.enabled || myEpoch !== this.epoch) return;
    this.clearWatchdogTimer();
    const intervalMs = Math.max(50, this.options.watchdog.probeIntervalMs ?? DEFAULT_PROBE_INTERVAL_MS);
    const timeoutMs = Math.max(200, this.options.watchdog.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS);
    const failureLimit = Math.max(1, this.options.watchdog.consecutiveFailureLimit ?? DEFAULT_CONSECUTIVE_FAILURE_LIMIT);
    const cooldownMs = Math.max(0, this.options.watchdog.restartCooldownMs ?? DEFAULT_RESTART_COOLDOWN_MS);
    const degradedLogIntervalMs = Math.max(
      0,
      this.options.watchdog.degradedLogIntervalMs ?? DEFAULT_DEGRADED_LOG_INTERVAL_MS,
    );
    const localPort = this.options.serverHandle.port;

    const triggerRestart = (reason: string): void => {
      if (myEpoch !== this.epoch) return;
      const nowMs = this.now();
      const elapsed = nowMs - this.lastRestartAt;
      if (this.lastRestartAt > 0 && elapsed < cooldownMs) {
        this.logError(
          `[${new Date(nowMs).toISOString()}] [tunnel-watchdog] 재시작 쿨다운 중 (${Math.ceil((cooldownMs - elapsed) / 1000)}초 남음)`,
        );
        return;
      }
      this.logError(`[${new Date(nowMs).toISOString()}] [tunnel-watchdog] Tailscale Funnel 재시작: ${reason}`);
      this.consecutiveProbeFailures = 0;
      this.lastRestartAt = nowMs;
      // End only the current session. The handle reopens it and keeps retrying,
      // so a reopen that fails cannot leave the tunnel without recovery.
      void handle.restart();
    };

    this.probeTimer = setInterval(() => {
      if (
        myEpoch !== this.epoch
        || !this.activeHandle
        || this.snapshot.state !== "connected"
        || this.probeInFlight
      ) {
        return;
      }
      this.probeInFlight = true;
      void (async () => {
        const route = await this.inspectFunnelRoute(httpsPort, localPort);
        if (myEpoch !== this.epoch) return;
        if (route.checked && !route.active) {
          triggerRestart(route.detail);
          return;
        }
        const result = await this.probeEndpoint(handle.publicUrl, {
          maxAttempts: 1,
          timeoutMs,
          skipDnsWait: true,
        });
        if (myEpoch !== this.epoch) return;
        if (result.ok) {
          const nowMs = this.now();
          if (result.degraded) {
            const signature = getDegradedSignature(result);
            const prev = this.degradedLogState;
            const shouldLog =
              prev === null
              || prev.signature !== signature
              || nowMs - prev.lastLoggedAt >= degradedLogIntervalMs;
            if (shouldLog) {
              this.logError(`[${new Date(nowMs).toISOString()}] [tunnel-watchdog] 부분 저하 감지: ${result.detail}`);
              this.degradedLogState = {
                signature,
                lastLoggedAt: nowMs,
              };
            }
          } else if (this.degradedLogState !== null) {
            this.logError(`[${new Date(nowMs).toISOString()}] [tunnel-watchdog] 부분 저하 복구됨: ${result.detail}`);
            this.degradedLogState = null;
          }
          this.consecutiveProbeFailures = 0;
          this.publish({ ...this.snapshot, probeStatus: result });
          return;
        }
        this.consecutiveProbeFailures += 1;
        this.logError(
          `[${new Date(this.now()).toISOString()}] [tunnel-watchdog] 프로브 실패 ${this.consecutiveProbeFailures}/${failureLimit}: ${result.detail}`,
        );
        this.publish({ ...this.snapshot, probeStatus: result });
        if (this.consecutiveProbeFailures < failureLimit) return;
        const localOk = await this.checkLocalHealthy(this.options.serverHandle.localBaseUrl);
        if (myEpoch !== this.epoch) return;
        if (!localOk) {
          this.logError(
            `[${new Date(this.now()).toISOString()}] [tunnel-watchdog] 로컬 서버(/healthz)도 비정상이라 터널 재시작을 건너뜁니다.`,
          );
          return;
        }
        triggerRestart(`연속 ${failureLimit}회 프로브 실패 (${result.detail})`);
      })()
        .catch((err) => {
          if (myEpoch !== this.epoch) return;
          const msg = err instanceof Error ? err.message : String(err);
          this.logError(`[${new Date(this.now()).toISOString()}] [tunnel-watchdog] 프로브 예외: ${msg}`);
        })
        .finally(() => {
          if (myEpoch === this.epoch) this.probeInFlight = false;
        });
    }, intervalMs);
    this.probeTimer.unref?.();
  }

  private persistConfig(): void {
    if (this.options.onPersistConfig) {
      this.options.onPersistConfig();
    } else {
      saveConfig(this.options.config, this.options.configDir);
    }
  }

  getSnapshot(): TunnelControllerSnapshot {
    return { ...this.snapshot };
  }

  private publish(next: TunnelControllerSnapshot): void {
    this.snapshot = next;
    this.options.serverHandle.setRuntimeMeta({
      tunnelMode: next.mode,
      probeStatus: next.probeStatus,
    });
    this.options.onStateChange?.({ ...next });
  }

  private async stopActiveHandleOnly(): Promise<void> {
    const handle = this.activeHandle;
    this.activeHandle = null;
    if (handle) {
      await handle.stop().catch(() => {});
    }
  }

  async start(params: StartManagedTunnelParams): Promise<TunnelControllerSnapshot> {
    const myEpoch = ++this.epoch;
    this.clearWatchdogTimer();
    this.consecutiveProbeFailures = 0;
    this.activeAbortController?.abort();
    this.activeAbortController = null;
    const run = this.transition.then(() => this.performStart(params, myEpoch));
    this.transition = run.catch(() => this.getSnapshot());
    return run;
  }

  async stop(): Promise<TunnelControllerSnapshot> {
    const myEpoch = ++this.epoch;
    this.clearWatchdogTimer();
    this.consecutiveProbeFailures = 0;
    this.activeAbortController?.abort();
    this.activeAbortController = null;
    // Immediately tear down any active handle even if an earlier transition is shutting down.
    await this.stopActiveHandleOnly();
    const run = this.transition.then(async () => {
      if (myEpoch !== this.epoch) return this.getSnapshot();
      await this.stopActiveHandleOnly();
      this.options.serverHandle.setPublicBaseUrl(this.options.serverHandle.localBaseUrl);
      const next: TunnelControllerSnapshot = {
        state: "idle",
        mode: "none",
      };
      this.publish(next);
      return next;
    });
    this.transition = run.catch(() => this.getSnapshot());
    return run;
  }

  private async performStart(
    params: StartManagedTunnelParams,
    myEpoch: number,
  ): Promise<TunnelControllerSnapshot> {
    if (myEpoch !== this.epoch) {
      return this.getSnapshot();
    }
    await this.stopActiveHandleOnly();

    const mode = params.mode;
    const httpsPort: TailscaleFunnelPort =
      params.httpsPort ?? this.options.config.tailscaleFunnelPort ?? 443;

    this.publish({
      state: "starting",
      mode,
    });

    const abortController = new AbortController();
    this.activeAbortController = abortController;
    const isCancelled = (): boolean => myEpoch !== this.epoch || abortController.signal.aborted;

    try {
      if (mode === "none") {
        if (isCancelled()) return this.getSnapshot();
        this.options.serverHandle.setPublicBaseUrl(this.options.serverHandle.localBaseUrl);
        if (params.persist !== false) {
          this.options.config.tunnelMode = "none";
          this.options.config.publicUrl = undefined;
          this.persistConfig();
        }
        const snap: TunnelControllerSnapshot = {
          state: "connected",
          mode: "none",
        };
        this.publish(snap);
        return snap;
      }

      if (mode === "custom") {
        const rawUrl = params.publicUrl ?? this.options.config.publicUrl ?? "";
        const norm = normalizeCustomPublicUrl(rawUrl);
        if (!norm.ok) {
          throw new Error(norm.error);
        }
        if (isCancelled()) return this.getSnapshot();
        this.options.serverHandle.setPublicBaseUrl(norm.url);
        if (params.persist !== false) {
          this.options.config.tunnelMode = "custom";
          this.options.config.publicUrl = norm.url;
          this.persistConfig();
        }
        const probeStatus = params.skipProbe ? undefined : await this.probeEndpoint(norm.url);
        if (isCancelled()) return this.getSnapshot();
        const snap: TunnelControllerSnapshot = {
          state: "connected",
          mode: "custom",
          publicUrl: norm.url,
          probeStatus,
        };
        this.publish(snap);
        return snap;
      }

      if (mode === "quick") {
        const handle = await startCloudflaredQuickTunnel(this.options.serverHandle.localBaseUrl, {
          signal: abortController.signal,
        });
        if (isCancelled()) {
          await handle.stop().catch(() => {});
          return this.getSnapshot();
        }
        this.activeHandle = handle;
        this.options.serverHandle.setPublicBaseUrl(handle.publicUrl);
        if (!params.skipPinRotate && !process.env.GEMINATION_PIN) {
          this.options.serverHandle.rotatePin();
        }
        if (params.persist !== false) {
          this.options.config.tunnelMode = "quick";
          this.options.config.publicUrl = undefined;
          this.persistConfig();
        }
        const probeStatus = params.skipProbe ? undefined : await this.probeEndpoint(handle.publicUrl);
        if (isCancelled()) {
          await this.stopActiveHandleOnly();
          return this.getSnapshot();
        }
        const snap: TunnelControllerSnapshot = {
          state: "connected",
          mode: "quick",
          publicUrl: handle.publicUrl,
          probeStatus,
        };
        this.publish(snap);
        return snap;
      }

      // Ignore a stale initial probe if its foreground session was lost.
      let connectionChanged = false;
      const handle = await this.startTailscale(this.options.serverHandle.localBaseUrl, {
        httpsPort,
        waitForReadyMs: params.waitForReadyMs,
        signal: abortController.signal,
        onConnectionChange: (publicUrl) => {
          if (isCancelled()) return;
          connectionChanged = true;
          this.options.serverHandle.setPublicBaseUrl(publicUrl ?? this.options.serverHandle.localBaseUrl);
          this.publish({ state: publicUrl ? "connected" : "starting", mode: "tailscale", publicUrl });
        },
        onNotice: (message) => {
          if (isCancelled()) return;
          console.log("");
          console.log(message);
          const enableUrl = extractTailscaleEnableUrl(message);
          if (enableUrl) {
            this.publish({
              ...this.snapshot,
              state: "starting",
              mode: "tailscale",
              tailscaleEnableUrl: enableUrl,
            });
            if (params.openEnableUrl && !connectionChanged) {
              openInBrowser(enableUrl);
            }
          }
        },
      });
      if (isCancelled()) {
        await handle.stop().catch(() => {});
        return this.getSnapshot();
      }
      this.activeHandle = handle;
      if (!connectionChanged) this.options.serverHandle.setPublicBaseUrl(handle.publicUrl);
      if (params.persist !== false) {
        this.options.config.tunnelMode = "tailscale";
        this.options.config.tailscaleFunnelPort = httpsPort;
        this.options.config.publicUrl = undefined;
        this.persistConfig();
      }
      const probeStatus = params.skipProbe ? undefined : await this.probeEndpoint(handle.publicUrl);
      if (isCancelled()) {
        await this.stopActiveHandleOnly();
        return this.getSnapshot();
      }
      if (connectionChanged) {
        this.startTailscaleWatchdog(handle, httpsPort, myEpoch);
        return this.getSnapshot();
      }
      const snap: TunnelControllerSnapshot = {
        state: "connected",
        mode: "tailscale",
        publicUrl: handle.publicUrl,
        probeStatus,
      };
      this.publish(snap);
      this.startTailscaleWatchdog(handle, httpsPort, myEpoch);
      return snap;
    } catch (err) {
      if (isCancelled()) {
        return this.getSnapshot();
      }
      const msg = err instanceof Error ? err.message : String(err);
      this.options.serverHandle.setPublicBaseUrl(this.options.serverHandle.localBaseUrl);
      const errSnap: TunnelControllerSnapshot = {
        state: "error",
        mode,
        error: msg,
        tailscaleEnableUrl: this.snapshot.tailscaleEnableUrl,
      };
      this.publish(errSnap);
      throw err;
    } finally {
      if (this.activeAbortController === abortController) {
        this.activeAbortController = null;
      }
    }
  }
}
