import { statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

const WRITER_ENV = "OMATION_MEMORY_WRITER";
const CWD_ENV = "OMATION_MEMORY_CWD";
const CAPTURE_TIMEOUT_MS = 5_000;
const ENV_ALLOWLIST = [
  "HOME", "USERPROFILE", "PATH", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL", "LC_CTYPE",
  "XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME",
  "APPDATA", "LOCALAPPDATA", "SystemRoot", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT",
  CWD_ENV, "OMATION_MEMORY_AGENT_DIR", "CODEX_HOME", "OMO_AGENT_DIR",
] as const;

type CaptureEnv = Record<string, string | undefined>;

export interface GeminiTurnCapture {
  readonly id: string;
  readonly user: string;
  readonly assistant: string;
  readonly session?: string;
}

export interface MemoryWriterResolution {
  readonly path?: string;
  readonly diagnostic?: string;
}

function isExecutableFile(path: string): boolean {
  if (!isAbsolute(path)) return false;
  try {
    const info = statSync(path);
    if (!info.isFile()) return false;
    if (process.platform === "win32") return /\.(?:exe|com)$/i.test(path);
    return (info.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

export function resolveMemoryWriter(
  env: CaptureEnv = process.env,
  home: string = env.HOME?.trim() || homedir(),
): MemoryWriterResolution {
  const supplied = env[WRITER_ENV];
  if (supplied === "off") return {};
  if (supplied !== undefined && supplied !== "") {
    if (!isAbsolute(supplied)) return { diagnostic: `${WRITER_ENV} must be an absolute executable path` };
    if (!isExecutableFile(supplied)) return { diagnostic: `${WRITER_ENV} is not an executable file` };
    return { path: supplied };
  }
  if (!home || !isAbsolute(home)) return {};
  const candidates = [join(home, ".local", "bin", "omation-memory")];
  if (process.platform === "win32") candidates.push(candidates[0] + ".exe");
  for (const candidate of candidates) {
    if (isExecutableFile(candidate)) return { path: candidate };
  }
  return {};
}

function captureCwd(env: CaptureEnv): string {
  const override = env[CWD_ENV]?.trim();
  if (override && isAbsolute(override)) return override;
  const cwd = process.cwd();
  return isAbsolute(cwd) ? cwd : "";
}

function writerEnvironment(env: CaptureEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of ENV_ALLOWLIST) {
    const value = env[name];
    if (value !== undefined && value !== "") out[name] = value;
  }
  return out;
}

export async function recordGeminiTurn(
  turn: GeminiTurnCapture,
  options: {
    readonly env?: CaptureEnv;
    readonly timeoutMs?: number;
    readonly onDiagnostic?: (message: string) => void;
  } = {},
): Promise<void> {
  const env = options.env ?? process.env;
  const report = options.onDiagnostic ?? ((message: string) => { console.error("omation-memory: " + message); });
  try {
    if (!turn.id.trim() || !turn.user.trim() || !turn.assistant.trim()) return;
    const writer = resolveMemoryWriter(env);
    if (writer.diagnostic) {
      report(writer.diagnostic);
      return;
    }
    if (!writer.path) return;
    const cwd = captureCwd(env);
    if (!cwd) {
      report("project cwd is unavailable");
      return;
    }
    const payload = {
      bot: "gemini",
      id: turn.id,
      user: turn.user,
      assistant: turn.assistant,
      cwd,
      ...(turn.session ? { session: turn.session } : {}),
    };
    const data = new TextEncoder().encode(JSON.stringify(payload) + "\n");
    const proc = (() => {
      try {
        return Bun.spawn([writer.path], {
          stdin: data,
          stdout: "ignore",
          stderr: "ignore",
          env: writerEnvironment(env),
        });
      } catch {
        return undefined;
      }
    })();
    if (!proc) {
      report("could not start writer");
      return;
    }
    const timeoutMs = options.timeoutMs ?? CAPTURE_TIMEOUT_MS;
    const timedOut = Symbol("timeout");
    const timeout = Promise.withResolvers<typeof timedOut>();
    const timer = setTimeout(() => {
      try { proc.kill(); } catch {}
      timeout.resolve(timedOut);
    }, timeoutMs);
    const exitCode = await Promise.race([proc.exited, timeout.promise]);
    clearTimeout(timer);
    if (exitCode === timedOut) {
      report("writer timed out");
      return;
    }
    if (exitCode !== 0) report(`writer exited with status ${exitCode}`);
  } catch {
    // Capture is best-effort and must never affect the caller's reply.
    try { report("capture failed"); } catch {}
  }
}
