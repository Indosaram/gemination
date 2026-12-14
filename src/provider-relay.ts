import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { version as PKG_VERSION } from "../package.json";
import { resolveConfigDir } from "./config.ts";
import { getClientConfigPath, writeJsonAtomic, writeTextAtomic } from "./mcp-clients.ts";
import { defaultPort } from "./provider-clients.ts";
import { ProviderError } from "./provider-release.ts";

export type RelayAction = "status" | "install" | "uninstall" | "build";
export type RelayTarget = "all" | "agy" | "claude";

export interface ProviderRelayOptions {
  readonly action?: string;
  readonly target?: string;
  readonly output?: string;
  readonly port?: number;
  readonly configDir?: string;
  readonly projectRoot?: string;
  readonly bunPath?: string;
  readonly noMcpMerge?: boolean;
  readonly env?: Record<string, string | undefined>;
  readonly homeDir?: string;
}

const PLUGIN_NAME = "gemination-relay";
const AGY_MANAGED_MARKER_FILE = ".gemination-managed";
const CLAUDE_MD_MARKER = "<!-- gemination-relay-managed -->";
const CLAUDE_JS_MARKER = "// gemination-relay-managed";

const RELAY_COMMANDS = [
  {
    name: "gemini-web",
    description: "Offload heavy questions or drafting to Gemini Web via the quota-saving relay subagent.",
    modelHint: "gemini-web",
    effort: "",
  },
  {
    name: "gemini-web-think",
    description: "Offload deep architecture or reasoning tasks to Gemini Web thinking mode asynchronously.",
    modelHint: "gemini-web-thinking",
    effort: "high",
  },
  {
    name: "gemini-web-fast",
    description: "Send a fast low-latency task to Gemini Web Quick/Flash mode via the relay subagent.",
    modelHint: "gemini-web-fast",
    effort: "low",
  },
  {
    name: "gemini-web-status",
    description: "Check or cancel running background Gemini Web relay tasks.",
    modelHint: "",
    effort: "",
  },
] as const;

function resolveRelayAction(raw?: string): RelayAction {
  const normalized = (raw ?? "status").trim().toLowerCase();
  switch (normalized) {
    case "status":
    case "install":
    case "uninstall":
    case "build":
      return normalized;
    default:
      throw new ProviderError(
        "Usage: gemination provider relay [status|install|uninstall|build] [--target all|agy|claude] [--output <dir>] [--no-mcp-merge]",
      );
  }
}

function resolveRelayTarget(raw?: string): RelayTarget {
  const normalized = (raw ?? "all").trim().toLowerCase();
  switch (normalized) {
    case "all":
      return "all";
    case "agy":
    case "antigravity":
      return "agy";
    case "claude":
    case "claude-code":
      return "claude";
    default:
      throw new ProviderError(`Unknown relay target ${JSON.stringify(raw)}. Choose all, agy, or claude.`);
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveAgyConfigRoot(env: Record<string, string | undefined>, home: string): string {
  return join(env.GEMINI_CONFIG_DIR?.trim() || join(home, ".gemini"), "config");
}

function resolveClaudeRoot(env: Record<string, string | undefined>, home: string): string {
  return env.CLAUDE_CONFIG_DIR?.trim() || join(home, ".claude");
}

function renderAgyPluginManifest(): string {
  return JSON.stringify(
    {
      name: PLUGIN_NAME,
      displayName: "Gemination Web Relay",
      version: PKG_VERSION,
      description:
        "Offload heavy reasoning, long-context analysis, and background generation to Gemination Browser Gateway via an isolated MCP server and lightweight relay subagent.",
      logo: "assets/logo.svg",
      author: { name: "Gemination" },
      repository: "https://github.com/remorser58/gemination",
      suggestedPrompts: [
        "/gemini-web Offload a prompt to Gemini Web via the quota-saving relay",
        "/gemini-web-think Run deep analysis in Gemini Web background mode",
        "/gemini-web-status Check Gemini Web background relay task status",
      ],
    },
    null,
    2,
  );
}

function renderLogoSvg(): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none">
  <rect width="64" height="64" rx="14" fill="#0F172A"/>
  <path d="M32 12L37.8 26.2L52 32L37.8 37.8L32 52L26.2 37.8L12 32L26.2 26.2L32 12Z" fill="#38BDF8"/>
</svg>
`;
}

function buildRelayMcpServerEntry(
  projectRoot: string,
  configDir: string,
  port: number,
  bunPath: string,
): { command: string; args: string[] } {
  const cliEntry = join(resolve(projectRoot), "src", "cli.ts");
  return {
    command: bunPath,
    args: [
      "run",
      cliEntry,
      "provider",
      "mcp-stdio",
      "--config-dir",
      resolve(configDir),
      "--port",
      String(port),
    ],
  };
}

function renderAgyHooksJson(): string {
  return JSON.stringify(
    {
      "gemination-relay-invocation": {
        PreInvocation: [
          {
            type: "command",
            command: "./hooks/pre-invocation.sh",
            timeout: 10,
          },
        ],
      },
    },
    null,
    2,
  );
}

function renderAgyPreInvocationSh(): string {
  return `#!/bin/sh
set -eu

BUN_BIN=""
if command -v bun >/dev/null 2>&1; then
  BUN_BIN="$(command -v bun)"
elif [ -x "$HOME/.bun/bin/bun" ]; then
  BUN_BIN="$HOME/.bun/bin/bun"
elif [ -x "/opt/homebrew/bin/bun" ]; then
  BUN_BIN="/opt/homebrew/bin/bun"
elif [ -x "/usr/local/bin/bun" ]; then
  BUN_BIN="/usr/local/bin/bun"
fi

if [ -z "$BUN_BIN" ]; then
  echo '{}'
  exit 0
fi

ROOT="\${PLUGIN_ROOT:-$(cd "$(dirname "$0")/.." && pwd)}"
exec "$BUN_BIN" run "$ROOT/hooks/pre-invocation.mjs"
`;
}

function renderAgyPreInvocationMjs(): string {
  return `import { readFileSync } from "node:fs";

let payload = {};
try {
  const raw = readFileSync(0, "utf8").trim();
  if (raw) payload = JSON.parse(raw);
} catch {
  console.log("{}");
  process.exit(0);
}

if ((payload.invocationNum ?? 0) !== 0) {
  console.log("{}");
  process.exit(0);
}

const input = typeof payload.lastUserInput === "string" ? payload.lastUserInput.trim() : "";
const match = input.match(/^\\/(gemini-web(?:-think|-fast|-status)?)\\b(?:\\s+(.*))?$/is);
if (!match) {
  console.log("{}");
  process.exit(0);
}

const cmd = match[1].toLowerCase();
let guidance =
  "Delegate this request to subagent TypeName \\"gemini-web-relay\\" with Model \\"flash_lite\\" (fallback to \\"flash\\" if unavailable) so your primary model quota is preserved. Pass the prompt directly and let the relay subagent call the gemination-relay MCP tool gemini_web_relay_chat.";

if (cmd === "gemini-web-think") {
  guidance =
    "Delegate this request to subagent TypeName \\"gemini-web-relay\\" with Model \\"flash_lite\\". Instruct the relay to invoke gemini_web_relay_chat with reasoning_effort=\\"high\\" (or thinking model if listed), async=true, wait_ms=5000, and poll with gemini_web_task_status if still running.";
} else if (cmd === "gemini-web-fast") {
  guidance =
    "Delegate this request to subagent TypeName \\"gemini-web-relay\\" with Model \\"flash_lite\\". Instruct the relay to invoke gemini_web_relay_chat targeting a fast/quick web mode with reasoning_effort=\\"low\\".";
} else if (cmd === "gemini-web-status") {
  guidance =
    "Delegate this request to subagent TypeName \\"gemini-web-relay\\" with Model \\"flash_lite\\" to check or cancel background tasks using gemini_web_task_status / gemini_web_task_cancel.";
}

console.log(
  JSON.stringify({
    injectSteps: [
      {
        systemMessage: {
          systemMessage: \`<gemination-relay command="/\${cmd}">\\n\${guidance}\\n</gemination-relay>\`,
        },
      },
    ],
  }),
);
`;
}

function renderAgyRelayAgentMd(): string {
  return `---
name: gemini-web-relay
description: "Quota-saving Gemini Web relay subagent using Flash Lite to invoke Gemination Gateway MCP tools."
mainAgent: false
subagent: true
commandExecutionPolicy: off
---

# Gemini Web Relay Subagent

${CLAUDE_MD_MARKER}

You are the lightweight \`gemini-web-relay\` subagent. Route prompts exclusively through the Gemination Web Relay MCP tools (\`gemini_web_*\`):

1. Call \`gemini_web_models\` when you need to discover listed Gemini Web mode IDs.
2. Call \`gemini_web_relay_chat\` to offload the user prompt (default \`async: true\` with \`wait_ms: 8000\` for long prompts; poll \`gemini_web_task_status\` until finished).
3. Call \`gemini_web_task_cancel\` if requested to cancel a running task.
4. Never read credentials or bypass Gemination's security boundaries. Return concise shielded outputs verbatim.
`;
}

function renderAgyRulesMarkdown(): string {
  return `# Gemination Web Relay Rules

- When the user invokes \`/gemini-web\`, \`/gemini-web-think\`, \`/gemini-web-fast\`, or \`/gemini-web-status\`, delegate via \`invoke_subagent\` with \`TypeName: "gemini-web-relay"\` and \`Model: "flash_lite"\` (falling back to \`"flash"\` if unavailable) so flagship model quota is conserved.
- Prefer async execution (\`async: true\`) plus \`gemini_web_task_status\` polling for deep-thinking tasks.
`;
}

function renderSkillMarkdown(cmd: (typeof RELAY_COMMANDS)[number]): string {
  const modeHint = cmd.effort ? `Use \`reasoning_effort: "${cmd.effort}"\`.` : "Use default reasoning level.";
  return `---
name: ${cmd.name}
description: "${cmd.description}"
---

# /${cmd.name}

${CLAUDE_MD_MARKER}

Offload this turn to the \`gemini-web-relay\` subagent via \`invoke_subagent\` (\`TypeName: "gemini-web-relay"\`, \`Model: "flash_lite"\`):

- Pass the user prompt to the \`gemini_web_relay_chat\` relay MCP tool.
- ${modeHint}
- Return the subagent's response cleanly without fabricating unverified output.
`;
}

export function writeAgyRelayPluginBundle(
  pluginDir: string,
  options: {
    readonly projectRoot: string;
    readonly configDir: string;
    readonly port: number;
    readonly bunPath: string;
  },
): string {
  const dir = resolve(pluginDir);
  mkdirSync(join(dir, "assets"), { recursive: true, mode: 0o755 });
  mkdirSync(join(dir, "hooks"), { recursive: true, mode: 0o755 });
  mkdirSync(join(dir, "agents"), { recursive: true, mode: 0o755 });
  mkdirSync(join(dir, "rules"), { recursive: true, mode: 0o755 });
  mkdirSync(join(dir, "skills"), { recursive: true, mode: 0o755 });

  writeFileSync(join(dir, "plugin.json"), `${renderAgyPluginManifest()}\n`, "utf8");
  writeFileSync(join(dir, "assets", "logo.svg"), renderLogoSvg(), "utf8");
  writeFileSync(
    join(dir, "mcp_config.json"),
    `${JSON.stringify({ mcpServers: { web: buildRelayMcpServerEntry(options.projectRoot, options.configDir, options.port, options.bunPath) } }, null, 2)}\n`,
    "utf8",
  );
  writeFileSync(join(dir, "hooks.json"), `${renderAgyHooksJson()}\n`, "utf8");
  const shPath = join(dir, "hooks", "pre-invocation.sh");
  writeFileSync(shPath, renderAgyPreInvocationSh(), "utf8");
  try {
    chmodSync(shPath, 0o755);
  } catch {
    // Non-POSIX FS.
  }
  writeFileSync(join(dir, "hooks", "pre-invocation.mjs"), renderAgyPreInvocationMjs(), "utf8");
  writeFileSync(join(dir, "agents", "gemini-web-relay.md"), renderAgyRelayAgentMd(), "utf8");
  writeFileSync(join(dir, "rules", "AGENTS.md"), renderAgyRulesMarkdown(), "utf8");
  for (const cmd of RELAY_COMMANDS) {
    const skillDir = join(dir, "skills", cmd.name);
    mkdirSync(skillDir, { recursive: true, mode: 0o755 });
    writeFileSync(join(skillDir, "SKILL.md"), renderSkillMarkdown(cmd), "utf8");
  }
  writeFileSync(
    join(dir, AGY_MANAGED_MARKER_FILE),
    `${JSON.stringify({ managedBy: "gemination", version: PKG_VERSION }, null, 2)}\n`,
    "utf8",
  );
  return dir;
}

function validateAgyPluginStrict(pluginDir: string): { ran: boolean; ok: boolean; output: string } {
  const agyBin = Bun.which("agy");
  if (!agyBin) {
    return { ran: false, ok: true, output: "agy CLI not found on PATH; skipped strict CLI check." };
  }
  const res = Bun.spawnSync([agyBin, "plugin", "validate", "--strict", pluginDir], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const text = `${Buffer.from(res.stdout).toString("utf8")}\n${Buffer.from(res.stderr).toString("utf8")}`.trim();
  return { ran: true, ok: res.exitCode === 0, output: text };
}

function mergeJsonMcpServer(
  filePath: string,
  entry: { command: string; args: string[] } | null,
  includeTypeStdio: boolean,
): { changed: boolean } {
  let root: Record<string, unknown> = {};
  if (existsSync(filePath)) {
    const raw = readFileSync(filePath, "utf8").trim();
    if (raw) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (err) {
        throw new ProviderError(`Invalid JSON in ${filePath}: ${String(err)}`);
      }
      if (!isPlainRecord(parsed)) {
        throw new ProviderError(`Expected JSON object root in ${filePath}.`);
      }
      root = { ...parsed };
    }
  } else if (entry === null) {
    return { changed: false };
  }

  const existing = root.mcpServers;
  if (existing !== undefined && !isPlainRecord(existing)) {
    throw new ProviderError(`Expected mcpServers object in ${filePath}.`);
  }
  const servers = isPlainRecord(existing) ? { ...existing } : {};
  if (entry === null) {
    if (!Object.prototype.hasOwnProperty.call(servers, PLUGIN_NAME)) {
      return { changed: false };
    }
    delete servers[PLUGIN_NAME];
    writeJsonAtomic(filePath, { ...root, mcpServers: servers });
    return { changed: true };
  }

  servers[PLUGIN_NAME] = includeTypeStdio
    ? { type: "stdio", command: entry.command, args: entry.args }
    : { command: entry.command, args: entry.args };
  writeJsonAtomic(filePath, { ...root, mcpServers: servers });
  return { changed: true };
}

function updateAgyPluginEnablement(agyConfigRoot: string, enable: boolean): void {
  const cfgPath = join(agyConfigRoot, "config.json");
  let root: Record<string, unknown> = {};
  if (existsSync(cfgPath)) {
    const raw = readFileSync(cfgPath, "utf8").trim();
    if (raw) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return;
      }
      if (!isPlainRecord(parsed)) return;
      root = { ...parsed };
    }
  } else if (!enable) {
    return;
  }
  const plugins = isPlainRecord(root.plugins) ? { ...root.plugins } : {};
  if (enable) {
    plugins[PLUGIN_NAME] = true;
  } else {
    delete plugins[PLUGIN_NAME];
  }
  writeJsonAtomic(cfgPath, { ...root, plugins });
}

function renderClaudeRelayAgentMd(): string {
  return `---
name: gemini-web-relay
description: "Lightweight Haiku relay that dispatches prompts to Gemination Browser Gateway via gemination-relay MCP tools."
model: haiku
tools: mcp__gemination-relay__gemini_web_models, mcp__gemination-relay__gemini_web_relay_chat, mcp__gemination-relay__gemini_web_task_status, mcp__gemination-relay__gemini_web_task_cancel
---

${CLAUDE_MD_MARKER}

You offload work to the local Gemination Browser Gateway using \`mcp__gemination-relay__*\`:
- Discover listed modes with \`gemini_web_models\` if needed.
- Dispatch prompts with \`gemini_web_relay_chat\` (prefer \`async: true\` + \`wait_ms: 8000\` for complex prompts, then poll \`gemini_web_task_status\`).
- Return exact shielded output without fabricating tool results.
`;
}

function renderClaudeCommandMd(cmd: (typeof RELAY_COMMANDS)[number]): string {
  const effortLine = cmd.effort ? `- Pass \`reasoning_effort: "${cmd.effort}"\`.\n` : "";
  return `---
description: ${cmd.description}
---

${CLAUDE_MD_MARKER}

Delegate this task to the \`gemini-web-relay\` Haiku subagent (or directly call \`mcp__gemination-relay__gemini_web_relay_chat\`):
${effortLine}- Prompt: $ARGUMENTS
`;
}

function renderClaudeHookScript(): string {
  return `${CLAUDE_JS_MARKER}
import { readFileSync } from "node:fs";

let payload = {};
try {
  const raw = readFileSync(0, "utf8").trim();
  if (raw) payload = JSON.parse(raw);
} catch {
  process.exit(0);
}
const prompt = typeof payload.prompt === "string" ? payload.prompt.trim() : "";
if (!/^\\/gemini-web(?:-think|-fast|-status)?\\b/i.test(prompt)) {
  process.exit(0);
}
console.log(
  "Delegate this /gemini-web request to the gemini-web-relay Haiku subagent via mcp__gemination-relay__* tools.",
);
`;
}

function updateClaudeSettingsHook(
  settingsPath: string,
  hookScriptPath: string,
  bunPath: string,
  enable: boolean,
): void {
  let root: Record<string, unknown> = {};
  if (existsSync(settingsPath)) {
    const raw = readFileSync(settingsPath, "utf8").trim();
    if (raw) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (err) {
        throw new ProviderError(`Invalid JSON in Claude settings (${settingsPath}): ${String(err)}`);
      }
      if (!isPlainRecord(parsed)) {
        throw new ProviderError(`Expected JSON object in Claude settings (${settingsPath}).`);
      }
      root = { ...parsed };
    }
  } else if (!enable) {
    return;
  }

  const commandLine = `${JSON.stringify(bunPath)} run ${JSON.stringify(hookScriptPath)}`;
  const hooks = isPlainRecord(root.hooks) ? { ...root.hooks } : {};
  const existingList = Array.isArray(hooks.UserPromptSubmit) ? hooks.UserPromptSubmit : [];
  const filtered = existingList.filter((entry) => {
    if (!isPlainRecord(entry) || !Array.isArray(entry.hooks)) return true;
    return !entry.hooks.some(
      (h) => isPlainRecord(h) && typeof h.command === "string" && h.command.includes("gemination-relay.mjs"),
    );
  });

  if (enable) {
    filtered.push({
      matcher: "^/gemini-web",
      hooks: [{ type: "command", command: commandLine }],
    });
  }
  hooks.UserPromptSubmit = filtered;
  writeJsonAtomic(settingsPath, { ...root, hooks });
}

function writeManagedClaudeFile(path: string, content: string, marker: string): void {
  if (existsSync(path)) {
    const existing = readFileSync(path, "utf8");
    if (!existing.includes(marker)) {
      throw new ProviderError(`Refusing to overwrite unmanaged file without marker: ${path}`);
    }
  }
  writeTextAtomic(path, content);
}

function removeManagedClaudeFile(path: string, marker: string): boolean {
  if (!existsSync(path)) return false;
  const existing = readFileSync(path, "utf8");
  if (!existing.includes(marker)) {
    throw new ProviderError(`Refusing to delete unmanaged file without marker: ${path}`);
  }
  rmSync(path, { force: true });
  return true;
}

export async function runProviderRelayCommand(options: ProviderRelayOptions): Promise<string> {
  const env = options.env ?? process.env;
  const home = options.homeDir?.trim() || env.HOME?.trim() || homedir();
  const action = resolveRelayAction(options.action);
  const target = resolveRelayTarget(options.target);
  const port = options.port ?? defaultPort;
  const cfgDir = resolveConfigDir({ configDir: options.configDir });
  const projectRoot = resolve(options.projectRoot ?? join(import.meta.dir, ".."));
  const bunPath = options.bunPath?.trim() || Bun.which("bun") || process.execPath;

  const agyRoot = resolveAgyConfigRoot(env, home);
  const agyPluginDest = join(agyRoot, "plugins", PLUGIN_NAME);
  const agyMcpPath = getClientConfigPath("antigravity", { env, homeDir: home });
  const claudeDir = resolveClaudeRoot(env, home);
  const claudeMcpPath = getClientConfigPath("claude-code", { env, homeDir: home });
  const lines: string[] = [];

  if (action === "build") {
    const outDir = resolve(options.output?.trim() || join(cfgDir, "relay", PLUGIN_NAME));
    writeAgyRelayPluginBundle(outDir, { projectRoot, configDir: cfgDir, port, bunPath });
    const check = validateAgyPluginStrict(outDir);
    if (check.ran && !check.ok) {
      throw new ProviderError(`Built plugin failed strict agy validation:\n${check.output}`);
    }
    lines.push(`Built Antigravity plugin: ${outDir}`);
    if (check.ran) {
      lines.push("agy plugin validate --strict: passed");
    }
    const output = lines.join("\n");
    console.log(output);
    return output;
  }

  if (action === "status") {
    if (target === "all" || target === "agy") {
      const hasPlugin = existsSync(join(agyPluginDest, "plugin.json"));
      const managed = existsSync(join(agyPluginDest, AGY_MANAGED_MARKER_FILE));
      const mcpRaw = existsSync(agyMcpPath) ? readFileSync(agyMcpPath, "utf8") : "";
      const hasMcp = mcpRaw.includes(`"${PLUGIN_NAME}"`);
      lines.push(
        `agy: plugin=${hasPlugin ? "installed" : "not_installed"} managed=${managed} mcp=${hasMcp} (${agyPluginDest})`,
      );
    }
    if (target === "all" || target === "claude") {
      const hasAgent = existsSync(join(claudeDir, "agents", "gemini-web-relay.md"));
      const hasHook = existsSync(join(claudeDir, "hooks", "gemination-relay.mjs"));
      const mcpRaw = existsSync(claudeMcpPath) ? readFileSync(claudeMcpPath, "utf8") : "";
      const hasMcp = mcpRaw.includes(`"${PLUGIN_NAME}"`);
      lines.push(`claude: agent=${hasAgent} hook=${hasHook} mcp=${hasMcp} (${claudeDir})`);
    }
    const output = lines.join("\n");
    console.log(output);
    return output;
  }

  if (action === "install") {
    if (target === "all" || target === "agy") {
      if (existsSync(agyPluginDest) && !existsSync(join(agyPluginDest, AGY_MANAGED_MARKER_FILE))) {
        throw new ProviderError(
          `Refusing to overwrite unmanaged Antigravity plugin directory: ${agyPluginDest}`,
        );
      }
      const stageDir = join(cfgDir, "relay", PLUGIN_NAME);
      writeAgyRelayPluginBundle(stageDir, { projectRoot, configDir: cfgDir, port, bunPath });
      const check = validateAgyPluginStrict(stageDir);
      if (check.ran && !check.ok) {
        throw new ProviderError(`Generated Antigravity plugin failed validation:\n${check.output}`);
      }
      mkdirSync(dirname(agyPluginDest), { recursive: true, mode: 0o755 });
      rmSync(agyPluginDest, { recursive: true, force: true });
      cpSync(stageDir, agyPluginDest, { recursive: true });
      updateAgyPluginEnablement(agyRoot, true);
      if (!options.noMcpMerge) {
        mergeJsonMcpServer(
          agyMcpPath,
          buildRelayMcpServerEntry(projectRoot, cfgDir, port, bunPath),
          false,
        );
      }
      lines.push(
        `agy: installed plugin at ${agyPluginDest}${options.noMcpMerge ? "" : ` and merged MCP in ${agyMcpPath}`}`,
      );
    }

    if (target === "all" || target === "claude") {
      mkdirSync(join(claudeDir, "agents"), { recursive: true, mode: 0o700 });
      mkdirSync(join(claudeDir, "commands"), { recursive: true, mode: 0o700 });
      mkdirSync(join(claudeDir, "hooks"), { recursive: true, mode: 0o700 });
      writeManagedClaudeFile(
        join(claudeDir, "agents", "gemini-web-relay.md"),
        renderClaudeRelayAgentMd(),
        CLAUDE_MD_MARKER,
      );
      for (const cmd of RELAY_COMMANDS) {
        writeManagedClaudeFile(
          join(claudeDir, "commands", `${cmd.name}.md`),
          renderClaudeCommandMd(cmd),
          CLAUDE_MD_MARKER,
        );
      }
      const hookScriptPath = join(claudeDir, "hooks", "gemination-relay.mjs");
      writeManagedClaudeFile(hookScriptPath, renderClaudeHookScript(), CLAUDE_JS_MARKER);
      updateClaudeSettingsHook(join(claudeDir, "settings.json"), hookScriptPath, bunPath, true);
      if (!options.noMcpMerge) {
        mergeJsonMcpServer(
          claudeMcpPath,
          buildRelayMcpServerEntry(projectRoot, cfgDir, port, bunPath),
          true,
        );
      }
      lines.push(
        `claude: installed relay commands/agent/hook in ${claudeDir}${options.noMcpMerge ? "" : ` and merged MCP in ${claudeMcpPath}`}`,
      );
    }
    const output = lines.join("\n");
    console.log(output);
    return output;
  }

  // uninstall
  if (target === "all" || target === "agy") {
    if (existsSync(agyPluginDest)) {
      if (!existsSync(join(agyPluginDest, AGY_MANAGED_MARKER_FILE))) {
        throw new ProviderError(
          `Refusing to uninstall unmanaged Antigravity plugin directory: ${agyPluginDest}`,
        );
      }
      rmSync(agyPluginDest, { recursive: true, force: true });
    }
    updateAgyPluginEnablement(agyRoot, false);
    mergeJsonMcpServer(agyMcpPath, null, false);
    lines.push(`agy: uninstalled ${PLUGIN_NAME}`);
  }
  if (target === "all" || target === "claude") {
    removeManagedClaudeFile(join(claudeDir, "agents", "gemini-web-relay.md"), CLAUDE_MD_MARKER);
    for (const cmd of RELAY_COMMANDS) {
      removeManagedClaudeFile(join(claudeDir, "commands", `${cmd.name}.md`), CLAUDE_MD_MARKER);
    }
    const hookScriptPath = join(claudeDir, "hooks", "gemination-relay.mjs");
    removeManagedClaudeFile(hookScriptPath, CLAUDE_JS_MARKER);
    updateClaudeSettingsHook(join(claudeDir, "settings.json"), hookScriptPath, bunPath, false);
    mergeJsonMcpServer(claudeMcpPath, null, true);
    lines.push(`claude: uninstalled ${PLUGIN_NAME}`);
  }
  const output = lines.join("\n");
  console.log(output);
  return output;
}
