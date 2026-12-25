import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export type LocalMcpClientId =
  | "gemini-cli"
  | "claude-desktop"
  | "claude-code"
  | "codex"
  | "opencode"
  | "cursor"
  | "omp"
  | "antigravity";

export interface StdioServerEntry {
  command: string;
  args: string[];
}

export interface LocalMcpClientStatus {
  id: LocalMcpClientId;
  label: string;
  configPath: string;
  cliInstalled?: boolean;
  cliBinary?: string | null;
  configExists: boolean;
  registered: boolean;
  upToDate: boolean;
  installCommand?: string;
}

export interface ClientPathOptions {
  env?: Record<string, string | undefined>;
  platform?: string;
  homeDir?: string;
  overridePath?: string;
}

const VALID_CLIENT_IDS: readonly LocalMcpClientId[] = [
  "gemini-cli",
  "claude-desktop",
  "claude-code",
  "codex",
  "opencode",
  "cursor",
  "omp",
  "antigravity",
];

/** Aliases map common CLI names (`agy`, `claude`) to their canonical client ID. */
const CLIENT_ALIASES: Readonly<Record<string, LocalMcpClientId>> = {
  agy: "antigravity",
  claude: "claude-code",
};

const CODEX_MCP_BEGIN = "# >>> gemination-mcp begin >>>";
const CODEX_MCP_END = "# <<< gemination-mcp end <<<";

export function isLocalMcpClientId(value: unknown): value is LocalMcpClientId {
  return typeof value === "string" && (VALID_CLIENT_IDS as readonly string[]).includes(value);
}

/** Resolve a user-typed client name (including `agy`) to a canonical client id. */
export function resolveLocalMcpClientId(value: unknown): LocalMcpClientId | null {
  if (typeof value !== "string") return null;
  const name = value.trim().toLowerCase();
  const aliased = CLIENT_ALIASES[name];
  if (aliased) return aliased;
  return isLocalMcpClientId(name) ? name : null;
}

export function localMcpClientIds(): readonly LocalMcpClientId[] {
  return VALID_CLIENT_IDS;
}

export function buildStdioServerEntry(
  projectRoot: string,
  configDir: string,
  options?: { bunPath?: string },
): StdioServerEntry {
  // A PATH-resolved bun survives a brew upgrade; process.execPath can be a version-pinned Cellar path.
  const bunPath = options?.bunPath?.trim() || Bun.which("bun") || process.execPath;
  const cliEntry = join(resolve(projectRoot), "src", "cli.ts");
  return {
    command: bunPath,
    args: ["run", cliEntry, "stdio", "--config-dir", resolve(configDir)],
  };
}

export function getClientConfigPath(
  clientId: LocalMcpClientId,
  options?: ClientPathOptions,
): string {
  if (options?.overridePath?.trim()) {
    return resolve(options.overridePath.trim());
  }
  const home = options?.homeDir?.trim() || homedir();
  const env = options?.env ?? process.env;
  const platform = options?.platform ?? process.platform;

  switch (clientId) {
    case "gemini-cli":
      return join(home, ".gemini", "settings.json");
    case "claude-desktop":
      if (platform === "darwin") {
        return join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json");
      }
      if (platform === "win32") {
        const appData = env.APPDATA?.trim() || join(home, "AppData", "Roaming");
        return join(appData, "Claude", "claude_desktop_config.json");
      }
      return join(env.XDG_CONFIG_HOME?.trim() || join(home, ".config"), "Claude", "claude_desktop_config.json");
    case "claude-code":
      return join(env.CLAUDE_CONFIG_DIR?.trim() || home, ".claude.json");
    case "codex":
      return join(env.CODEX_HOME?.trim() || join(home, ".codex"), "config.toml");
    case "opencode":
      if (platform === "win32") {
        const appData = env.APPDATA?.trim() || join(home, "AppData", "Roaming");
        return join(appData, "opencode", "opencode.json");
      }
      return join(env.XDG_CONFIG_HOME?.trim() || join(home, ".config"), "opencode", "opencode.json");
    case "cursor":
      return join(home, ".cursor", "mcp.json");
    case "omp": {
      const explicitAgentDir = env.PI_CODING_AGENT_DIR?.trim();
      if (explicitAgentDir) return join(explicitAgentDir, "mcp.json");
      const configRoot = env.PI_CONFIG_DIR?.trim() || join(home, ".omp");
      const profile = (env.OMP_PROFILE ?? env.PI_PROFILE)?.trim();
      return profile
        ? join(configRoot, "profiles", profile, "agent", "mcp.json")
        : join(configRoot, "agent", "mcp.json");
    }
    case "antigravity":
      // The Antigravity language server reads the shared Gemini config root, not
      // ~/.gemini/antigravity/mcp_config.json (verified against 2.36.0: that file is never opened).
      return join(env.GEMINI_CONFIG_DIR?.trim() || join(home, ".gemini"), "config", "mcp_config.json");
  }
}

function getClientLabel(clientId: LocalMcpClientId): string {
  switch (clientId) {
    case "gemini-cli":
      return "Gemini CLI (@google/gemini-cli)";
    case "claude-desktop":
      return "Claude Desktop";
    case "claude-code":
      return "Claude Code";
    case "codex":
      return "Codex CLI";
    case "opencode":
      return "OpenCode";
    case "cursor":
      return "Cursor";
    case "omp":
      return "Oh My Pi (omp)";
    case "antigravity":
      return "Google Antigravity (agy)";
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function splitManagedTomlBlock(
  raw: string,
  beginMarker: string,
  endMarker: string,
): { before: string; block: string | null; after: string; malformed: boolean } {
  const beginIdx = raw.indexOf(beginMarker);
  const endIdx = raw.indexOf(endMarker);
  if (beginIdx === -1 && endIdx === -1) {
    return { before: raw, block: null, after: "", malformed: false };
  }
  if (beginIdx === -1 || endIdx === -1 || endIdx < beginIdx) {
    return { before: raw, block: null, after: "", malformed: true };
  }
  const blockEnd = endIdx + endMarker.length;
  return {
    before: raw.slice(0, beginIdx),
    block: raw.slice(beginIdx, blockEnd),
    after: raw.slice(blockEnd),
    malformed: false,
  };
}

export function upsertManagedTomlBlock(
  raw: string,
  beginMarker: string,
  endMarker: string,
  sectionHeaderPattern: RegExp,
  blockBodyLines: readonly string[],
  unmanagedSectionName: string,
  filePath: string,
): string {
  const split = splitManagedTomlBlock(raw, beginMarker, endMarker);
  if (split.malformed) {
    throw new Error(`기존 TOML 관리 블록 마커가 손상되어 수정하지 않았습니다 (${filePath}).`);
  }
  const outside = `${split.before}\n${split.after}`;
  if (sectionHeaderPattern.test(outside)) {
    throw new Error(
      `관리 블록 밖의 기존 ${unmanagedSectionName} 설정을 보호하기 위해 수정하지 않았습니다 (${filePath}).`,
    );
  }
  const managed = `${[beginMarker, ...blockBodyLines, endMarker].join("\n")}\n`;
  if (split.block !== null) {
    const trimmedBefore = split.before.replace(/\s+$/u, "");
    const trimmedAfter = split.after.replace(/^\s+/u, "");
    return [trimmedBefore, managed.trimEnd(), trimmedAfter].filter(Boolean).join("\n\n") + "\n";
  }
  const trimmedRaw = raw.replace(/\s+$/u, "");
  return trimmedRaw ? `${trimmedRaw}\n\n${managed}` : managed;
}

export function removeManagedTomlBlock(
  raw: string,
  beginMarker: string,
  endMarker: string,
  sectionHeaderPattern: RegExp,
  unmanagedSectionName: string,
  filePath: string,
): { next: string; removed: boolean } {
  const split = splitManagedTomlBlock(raw, beginMarker, endMarker);
  if (split.malformed) {
    throw new Error(`기존 TOML 관리 블록 마커가 손상되어 해제하지 않았습니다 (${filePath}).`);
  }
  if (split.block === null) {
    if (sectionHeaderPattern.test(raw)) {
      throw new Error(
        `관리 블록 밖의 기존 ${unmanagedSectionName} 설정은 자동으로 제거하지 않습니다 (${filePath}).`,
      );
    }
    return { next: raw, removed: false };
  }
  const outside = `${split.before}\n${split.after}`;
  if (sectionHeaderPattern.test(outside)) {
    throw new Error(
      `관리 블록 밖의 기존 ${unmanagedSectionName} 설정은 자동으로 제거하지 않습니다 (${filePath}).`,
    );
  }
  const trimmedBefore = split.before.replace(/\s+$/u, "");
  const trimmedAfter = split.after.replace(/^\s+/u, "");
  const joined = [trimmedBefore, trimmedAfter].filter(Boolean).join("\n\n");
  return { next: joined ? `${joined}\n` : "", removed: true };
}

function buildCodexMcpBlockLines(entry: StdioServerEntry): string[] {
  return [
    "[mcp_servers.gemination]",
    `command = ${JSON.stringify(entry.command)}`,
    `args = ${JSON.stringify(entry.args)}`,
  ];
}

const CODEX_MCP_HEADER_RE = /^\s*\[mcp_servers\.gemination(?:\.|\s*\]|$)/mu;

function buildClientServerEntry(
  clientId: LocalMcpClientId,
  entry: StdioServerEntry,
): Record<string, unknown> {
  if (clientId === "omp" || clientId === "claude-code") {
    return { type: "stdio", command: entry.command, args: entry.args };
  }
  if (clientId === "opencode") {
    return { type: "local", command: [entry.command, ...entry.args], enabled: true };
  }
  return { command: entry.command, args: entry.args };
}

function entriesEqual(clientId: LocalMcpClientId, existing: unknown, target: StdioServerEntry): boolean {
  if (!isPlainRecord(existing)) return false;
  if (clientId === "opencode") {
    if (existing.type !== "local" || existing.enabled === false) return false;
    const cmd = existing.command;
    if (!Array.isArray(cmd) || cmd.length !== target.args.length + 1) {
      return false;
    }
    return cmd[0] === target.command && target.args.every((item, idx) => cmd[idx + 1] === item);
  }
  if (existing.command !== target.command) return false;
  if (!Array.isArray(existing.args) || existing.args.length !== target.args.length) return false;
  return existing.args.every((item, idx) => item === target.args[idx]);
}

function jsonServersContainerKey(clientId: LocalMcpClientId): "mcp" | "mcpServers" {
  return clientId === "opencode" ? "mcp" : "mcpServers";
}

function readExistingConfigNonThrowing(configPath: string): Record<string, unknown> | null {
  if (!existsSync(configPath)) return null;
  try {
    const raw = readFileSync(configPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    return isPlainRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function writeTextAtomic(targetPath: string, content: string): void {
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = join(dir, `.gemination-tmp-${process.pid}-${randomBytes(6).toString("hex")}.tmp`);
  writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
  renameSync(tmpPath, targetPath);
}

export function writeJsonAtomic(targetPath: string, payload: unknown): void {
  writeTextAtomic(targetPath, `${JSON.stringify(payload, null, 2)}\n`);
}

function detectCodexClientStatus(configPath: string, entry: StdioServerEntry): { registered: boolean; upToDate: boolean } {
  if (!existsSync(configPath)) {
    return { registered: false, upToDate: false };
  }
  let raw = "";
  try {
    raw = readFileSync(configPath, "utf8");
  } catch {
    return { registered: false, upToDate: false };
  }
  const split = splitManagedTomlBlock(raw, CODEX_MCP_BEGIN, CODEX_MCP_END);
  if (split.block !== null) {
    const expected = `${[CODEX_MCP_BEGIN, ...buildCodexMcpBlockLines(entry), CODEX_MCP_END].join("\n")}`;
    return { registered: true, upToDate: split.block.trim() === expected.trim() };
  }
  return {
    registered: CODEX_MCP_HEADER_RE.test(raw),
    upToDate: false,
  };
}

export function detectLocalClients(
  projectRoot: string,
  configDir: string,
  options?: {
    env?: Record<string, string | undefined>;
    platform?: string;
    homeDir?: string;
    bunPath?: string;
    overrides?: Partial<Record<LocalMcpClientId, string>>;
  },
): {
  clients: LocalMcpClientStatus[];
  stdioEntry: StdioServerEntry;
  snippetJson: string;
} {
  const stdioEntry = buildStdioServerEntry(projectRoot, configDir, { bunPath: options?.bunPath });
  const geminiBinary = Bun.which("gemini") ?? null;

  const clients: LocalMcpClientStatus[] = VALID_CLIENT_IDS.map((id) => {
    const configPath = getClientConfigPath(id, {
      env: options?.env,
      platform: options?.platform,
      homeDir: options?.homeDir,
      overridePath: options?.overrides?.[id],
    });
    const configExists = existsSync(configPath);
    let registered = false;
    let upToDate = false;
    if (id === "codex") {
      const codexState = detectCodexClientStatus(configPath, stdioEntry);
      registered = codexState.registered;
      upToDate = codexState.upToDate;
    } else {
      const parsed = readExistingConfigNonThrowing(configPath);
      const containerKey = jsonServersContainerKey(id);
      const servers = parsed && isPlainRecord(parsed[containerKey]) ? parsed[containerKey] : null;
      const gemEntry = servers ? servers.gemination : undefined;
      registered = Boolean(gemEntry && isPlainRecord(gemEntry));
      upToDate = registered && entriesEqual(id, gemEntry, stdioEntry);
    }

    return {
      id,
      label: getClientLabel(id),
      configPath,
      ...(id === "gemini-cli"
        ? {
            cliInstalled: Boolean(geminiBinary),
            cliBinary: geminiBinary,
            installCommand: "npm install -g @google/gemini-cli",
          }
        : {}),
      configExists,
      registered,
      upToDate,
    };
  });

  const snippetJson = `${JSON.stringify({ mcpServers: { gemination: stdioEntry } }, null, 2)}\n`;
  return { clients, stdioEntry, snippetJson };
}

export function registerLocalClient(
  clientId: LocalMcpClientId,
  projectRoot: string,
  configDir: string,
  options?: ClientPathOptions & { bunPath?: string },
): { configPath: string; backupPath?: string; entry: StdioServerEntry } {
  const configPath = getClientConfigPath(clientId, options);
  const entry = buildStdioServerEntry(projectRoot, configDir, { bunPath: options?.bunPath });

  if (clientId === "codex") {
    const rawExisting = existsSync(configPath) ? readFileSync(configPath, "utf8") : "";
    const next = upsertManagedTomlBlock(
      rawExisting,
      CODEX_MCP_BEGIN,
      CODEX_MCP_END,
      CODEX_MCP_HEADER_RE,
      buildCodexMcpBlockLines(entry),
      "[mcp_servers.gemination]",
      configPath,
    );
    let backupPath: string | undefined;
    if (rawExisting.trim().length > 0) {
      backupPath = `${configPath}.gemination.bak`;
      writeFileSync(backupPath, rawExisting, { encoding: "utf8", mode: 0o600 });
    }
    writeTextAtomic(configPath, next);
    return { configPath, ...(backupPath ? { backupPath } : {}), entry };
  }

  let rootObj: Record<string, unknown> = {};
  let rawExisting: string | null = null;

  if (existsSync(configPath)) {
    const raw = readFileSync(configPath, "utf8");
    const trimmed = raw.trim();
    if (trimmed.length > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(
          `기존 설정 파일 JSON 형식이 올바르지 않아 수정하지 않았습니다 (${configPath}): ${msg}`,
        );
      }
      if (!isPlainRecord(parsed)) {
        throw new Error(`기존 설정 파일의 루트가 JSON 객체가 아닙니다 (${configPath}).`);
      }
      rootObj = { ...parsed };
      rawExisting = raw;
    }
  }

  const containerKey = jsonServersContainerKey(clientId);
  const existingServers = rootObj[containerKey];
  if (existingServers !== undefined && !isPlainRecord(existingServers)) {
    throw new Error(`기존 설정 파일의 ${containerKey} 필드가 객체가 아닙니다 (${configPath}).`);
  }

  let backupPath: string | undefined;
  if (rawExisting !== null) {
    backupPath = `${configPath}.gemination.bak`;
    writeFileSync(backupPath, rawExisting, { encoding: "utf8", mode: 0o600 });
  }

  rootObj[containerKey] = {
    ...(isPlainRecord(existingServers) ? existingServers : {}),
    gemination: buildClientServerEntry(clientId, entry),
  };

  writeJsonAtomic(configPath, rootObj);
  return { configPath, ...(backupPath ? { backupPath } : {}), entry };
}

export function unregisterLocalClient(
  clientId: LocalMcpClientId,
  options?: ClientPathOptions,
): { configPath: string; removed: boolean } {
  const configPath = getClientConfigPath(clientId, options);
  if (!existsSync(configPath)) {
    return { configPath, removed: false };
  }
  const raw = readFileSync(configPath, "utf8");

  if (clientId === "codex") {
    const { next, removed } = removeManagedTomlBlock(
      raw,
      CODEX_MCP_BEGIN,
      CODEX_MCP_END,
      CODEX_MCP_HEADER_RE,
      "[mcp_servers.gemination]",
      configPath,
    );
    if (!removed) {
      return { configPath, removed: false };
    }
    writeTextAtomic(configPath, next);
    return { configPath, removed: true };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`설정 파일 JSON 형식이 올바르지 않아 해제하지 않았습니다 (${configPath}): ${msg}`);
  }
  const containerKey = jsonServersContainerKey(clientId);
  if (!isPlainRecord(parsed) || !isPlainRecord(parsed[containerKey])) {
    return { configPath, removed: false };
  }
  const container = parsed[containerKey];
  if (!Object.prototype.hasOwnProperty.call(container, "gemination")) {
    return { configPath, removed: false };
  }

  const nextServers = { ...container };
  delete nextServers.gemination;
  const nextRoot = { ...parsed, [containerKey]: nextServers };
  writeJsonAtomic(configPath, nextRoot);
  return { configPath, removed: true };
}
