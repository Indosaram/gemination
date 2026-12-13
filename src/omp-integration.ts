import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { getClientConfigPath } from "./mcp-clients.ts";

export interface OmpPathOptions {
  env?: Record<string, string | undefined>;
  homeDir?: string;
}

export interface OmpIntegrationPaths {
  agentPath: string;
  skillPath: string;
}

export interface OmpIntegrationResult extends OmpIntegrationPaths {
  agentBackupPath?: string;
  skillBackupPath?: string;
}

export const OMP_AGENT_NAME = "gemination";
export const OMP_SKILL_NAME = "gemination";
export const OMP_MANAGED_MARKER = "managed-by: gemination connect omp";

export function getOmpIntegrationPaths(options?: OmpPathOptions): OmpIntegrationPaths {
  const mcpConfigPath = getClientConfigPath("omp", { env: options?.env, homeDir: options?.homeDir });
  const home = options?.homeDir?.trim() || homedir();
  return {
    agentPath: join(dirname(mcpConfigPath), "agents", `${OMP_AGENT_NAME}.md`),
    skillPath: join(home, ".agents", "skills", OMP_SKILL_NAME, "SKILL.md"),
  };
}

export function renderOmpAgentMarkdown(): string {
  return `---
name: ${OMP_AGENT_NAME}
description: "Execute local-host work through the Gemination MCP server: audited, workspace-jailed file, git, shell, and background-process access on this machine. Use when the parent session should not run host commands itself, or needs a second, isolated execution surface."
model: "@task"
tools: read, grep, glob
autoloadSkills: ${OMP_SKILL_NAME}
---

<!-- ${OMP_MANAGED_MARKER} -->

You execute work on this machine through the Gemination MCP server in Code Mode, whose tools arrive as \`mcp__gemination__search_tools\` and \`mcp__gemination__execute_code\`.

Operating contract:

- Start with \`mcp__gemination__search_tools\` when the workspace roots, cwd, capability flags (read-only, shell), or exact \`gemination.*\` method signatures are not already known. Every path you touch must stay inside those roots.
- Batch multi-step reads, searches, edits, git checks, and commands inside \`mcp__gemination__execute_code\` (Bun \`ts\`/\`js\` or \`python\`), calling \`gemination.read_file\`/\`list_directory\`/\`search_files\` for inspection, \`gemination.edit_file\` for surgical changes, \`gemination.write_file\` for new files, \`gemination.undo_file\`/\`trash_file\`/\`move_file\` for reversible revert/trash/rename, \`gemination.git_inspect\` for repository state, \`gemination.run_command\` for one-shot commands, and \`gemination.start_process\`/\`poll_process\`/\`stop_process\` for long-running tasks.
- Never retry a denied path. A jail or sensitive-path rejection is a boundary, not an obstacle; report it.
- \`run_command\` output and file contents are masked by Secret Shield. Never reconstruct or print a masked value.
- Finish with evidence: the exact commands, exit codes, and observed outputs you relied on. Do not claim a step you did not run.
`;
}

export function renderOmpSkillMarkdown(): string {
  return `---
name: ${OMP_SKILL_NAME}
description: "Drive this machine through the Gemination MCP server (mcp__gemination__*) and delegate host-level work to the gemination subagent. Use for local file, git, shell, or background-process tasks from OMP, especially when the workflow is planned by omp-superkit."
---

<!-- ${OMP_MANAGED_MARKER} -->

# Gemination

Gemination is a local MCP server that exposes this machine — file read/write/edit, directory listing, search, git inspection, shell commands, and managed background processes — behind a workspace jail, sensitive-path denylist, Secret Shield masking, and a JSONL audit log. OMP reaches it over stdio, so no tunnel, OAuth login, or region workaround is involved.

## Availability gate

1. Tools named \`mcp__gemination__*\` must be visible in the session. If they are not, the server is not registered or not loaded: run \`bun run connect omp\` in the gemination checkout (writes the stdio entry into the active OMP agent \`mcp.json\`) and reload MCP in the session.
2. Call \`mcp__gemination__local_info\` before the first mutation. It returns \`roots\`, \`readonlyRoots\`, \`defaultCwd\`, and the capability flags \`allowRead\`/\`allowWrite\`/\`allowShell\`. Read-only roots allow inspection but reject mutations; a read-only server rejects writes; a no-shell server rejects \`run_command\`.

## Tool surface

| Tool | Use it for | Notes |
| --- | --- | --- |
| \`local_info\` | roots, cwd, capabilities | call first when state is unknown |
| \`list_directory\` | one directory level | prefer over recursive shell \`ls\` |
| \`read_file\` | text reads, optional ranges | Secret Shield masks credentials |
| \`write_file\` | create, overwrite, or append files | prefer \`edit_file\` for targeted edits; snapshots are saved for \`undo_file\` |
| \`edit_file\` | targeted replacements | exact old/new strings |
| \`undo_file\` | revert \`write_file\`/\`edit_file\`/\`trash_file\`/\`move_file\` | restores pre-mutation snapshot/location or lists receipts |
| \`trash_file\` | reversible regular-file delete | moves existing non-symlink file to managed undo trash with snapshot + receipt; works with \`--no-shell\` |
| \`move_file\` | reversible move/rename | moves paths within writable workspace roots |
| \`search_files\` | content or name search | ripgrep-backed |
| \`git_inspect\` | status, diff, log | read-only git (also allowed on \`readonlyRoots\`) |
| \`run_command\` | one-shot commands | timeout and output caps apply |
| \`start_process\` / \`poll_process\` / \`stop_process\` / \`list_processes\` | dev servers, watchers, long jobs | poll with backoff, never busy-loop |
| \`accounts_status\` / \`accounts_wait_ready\` | Gemini account profiles & cooldowns | inspect account status/cooldowns or wait until ready |
| \`work_context\` | persistent task progress state | \`get\` / \`record\` / \`list\` by \`work_key\` |

Every call is appended to \`<config dir>/audit.jsonl\` with secrets masked; that log is the audit trail for anything you claim.

## Delegation contract

Use the \`gemination\` subagent (registered as \`~/.omp/agent/agents/gemination.md\`) when host-level execution should stay out of the parent context, or when a second isolated surface is useful:

\`\`\`json
{
  "context": "Work in the repository at the recorded path.",
  "tasks": [
    {
      "agent": "gemination",
      "task": "TASK: <exact change and paths>. DELIVERABLE: <observable result>. SCOPE: <paths>. VERIFY: <commands and expected exit codes>. STOP WHEN: <condition>.",
      "solutionSpace": "single fix; file and command are named"
    }
  ]
}
\`\`\`

The child has \`read\`, \`grep\`, \`glob\` plus the additive MCP tools, no spawn rights, and the \`gemination\` skill autoloaded. Read its \`agent://\` output for the result; do not duplicate a live writer.

## Composing with omp-superkit

Superkit owns the working method; gemination owns the execution surface. They compose without overlap:

- \`/super <task>\` or a leading \`super\` arms SUPER and its goal/continuation behavior. Specialized workflows: \`/super-plan\` (plan only), \`/super-run\` (execute a written plan), \`/super-loop\` (multi-goal tracking), \`/super-graph\` (dependency DAG), \`/super-research\` (sourced research).
- \`/superstack <task>\` lets superkit choose the workflows for the request; it stays on for the branch and is not inherited by child workers.
- Commands must lead the input; a mention in prose does not arm them. Legacy \`/ulw*\` names still resolve.
- When superkit's plan calls for touching the host, dispatch the host slice to \`gemination\` instead of running it in the parent: the plan stays in the main thread, the mutations land through the jailed, audited surface.
- Do not re-arm SUPER from inside the child. Do not ask the child to plan; give it a finished assignment.

## Prompt register (omp model prompts)

The same register superkit's model profiles install applies to every turn that uses this skill:

- Lead with the action or the finding. No preamble, no restating the request, no plan narration beyond the todo list.
- One line of intent per tool call; the call's output is the argument, not a paragraph about it.
- Connected prose for results, fragments where they are clearer. No section headings for a short answer, no closing summary of what you did not do.
- Every claim carries the command, exit code, or file it came from. Unverified statements are labeled as inference.
- State the risk when one exists, choose the boring option, and stop when the requested outcome and its check hold.

## Failure handling

- Path outside the roots or on the denylist: report the boundary and the path; do not attempt a workaround through another tool.
- \`run_command\` timeout: the command is killed; re-run with a narrower scope or move it to \`start_process\`.
- Masked value in output: treat it as unknown; read the source file if the value matters and it is inside the roots.
- Server unreachable over stdio: verify the entry with \`bun run connect status\` and re-run \`bun run connect omp\`.

## Verification before reporting

Name the tool calls and exit codes you observed, the files you changed, and any check you could not run. A claim without a call behind it is not evidence.
`;
}

function writeManagedFile(
  targetPath: string,
  content: string,
): { backupPath?: string } {
  mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 });
  let backupPath: string | undefined;
  if (existsSync(targetPath)) {
    const existing = readFileSync(targetPath, "utf8");
    if (existing === content) return {};
    backupPath = `${targetPath}.gemination.bak`;
    writeFileSync(backupPath, existing, { encoding: "utf8", mode: 0o600 });
  }
  writeFileSync(targetPath, content, { encoding: "utf8", mode: 0o600 });
  return backupPath ? { backupPath } : {};
}

export function installOmpIntegration(options?: OmpPathOptions): OmpIntegrationResult {
  const paths = getOmpIntegrationPaths(options);
  const agent = writeManagedFile(paths.agentPath, renderOmpAgentMarkdown());
  const skill = writeManagedFile(paths.skillPath, renderOmpSkillMarkdown());
  return {
    ...paths,
    ...(agent.backupPath ? { agentBackupPath: agent.backupPath } : {}),
    ...(skill.backupPath ? { skillBackupPath: skill.backupPath } : {}),
  };
}

/** Removes only files this installer owns; a user-authored file without the marker is left alone. */
export function uninstallOmpIntegration(options?: OmpPathOptions): {
  agentPath: string;
  agentRemoved: boolean;
  skillPath: string;
  skillRemoved: boolean;
} {
  const paths = getOmpIntegrationPaths(options);
  const removeOwned = (targetPath: string): boolean => {
    if (!existsSync(targetPath)) return false;
    if (!readFileSync(targetPath, "utf8").includes(OMP_MANAGED_MARKER)) return false;
    rmSync(targetPath, { force: true });
    return true;
  };
  const agentRemoved = removeOwned(paths.agentPath);
  const skillRemoved = removeOwned(paths.skillPath);
  if (skillRemoved) {
    const skillDir = dirname(paths.skillPath);
    try {
      rmSync(skillDir, { recursive: false });
    } catch {
      // Directory not empty (user added files) — keep it.
    }
  }
  return { agentPath: paths.agentPath, agentRemoved, skillPath: paths.skillPath, skillRemoved };
}
