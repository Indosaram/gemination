import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { canonicalizePath } from "../src/canonical-path.ts";
import { defaultConfig, defaultWorkspaceCwd, loadConfig } from "../src/config.ts";
import { startGeminationHttpServer } from "../src/http-server.ts";
import { OAuthServer } from "../src/oauth.ts";
import { renderOmpSkillMarkdown } from "../src/omp-integration.ts";
import { ProcessManager } from "../src/process-manager.ts";
import { AuditLogger } from "../src/security.ts";
import { createGeminationMcpServer } from "../src/tools.ts";
import type { GeminationConfig } from "../src/types.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(dir: string): void {
  const gitBin = Bun.which("git");
  if (!gitBin) throw new Error("git binary required for readonly-studio test");
  const runGit = (args: string[]) => {
    const res = Bun.spawnSync([gitBin, ...args], { cwd: dir, stdout: "pipe", stderr: "pipe" });
    if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr.toString()}`);
  };
  runGit(["init"]);
  runGit(["add", "."]);
  runGit(["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "init"]);
}

function parseToolJson(result: Awaited<ReturnType<Client["callTool"]>>): Record<string, unknown> {
  const content = (result.content as Array<{ type: string; text?: string }>) ?? [];
  return JSON.parse(content[0]?.text ?? "{}") as Record<string, unknown>;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("readonlyRoots parity across MCP defaultCwd, Studio endpoints, and OMP skill", () => {
  test("MCP defaultCwd operates read-only and blocks writes when roots is empty", async () => {
    const roRoot = canonicalizePath(makeTempDir("gemination-ro-mcp-"));
    const configDir = makeTempDir("gemination-ro-cfg-");
    writeFileSync(join(roRoot, "notes.txt"), "hello readonly\n");
    initGitRepo(roRoot);
    const config: GeminationConfig = { ...defaultConfig(), roots: [], readonlyRoots: [roRoot] };
    const processManager = new ProcessManager();
    const mcpServer = createGeminationMcpServer({
      config, configDir, defaultCwd: defaultWorkspaceCwd(config), audit: new AuditLogger(configDir), processManager,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "ro-test", version: "1.0.0" });
    await Promise.all([mcpServer.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const info = parseToolJson(await client.callTool({ name: "local_info", arguments: {} }));
      expect(info).toMatchObject({ roots: [], readonlyRoots: [roRoot], defaultCwd: roRoot });
      expect((await client.callTool({ name: "list_directory", arguments: {} })).isError).not.toBe(true);
      expect(String(parseToolJson(await client.callTool({ name: "read_file", arguments: { path: "notes.txt" } })).content)).toContain("hello readonly");
      expect(JSON.stringify(parseToolJson(await client.callTool({ name: "search_files", arguments: { pattern: "hello" } })))).toContain("notes.txt");
      expect((await client.callTool({ name: "git_inspect", arguments: { action: "status" } })).isError).not.toBe(true);

      for (const [name, args] of [
        ["write_file", { path: "new.txt", content: "blocked" }],
        ["edit_file", { path: "notes.txt", old_text: "hello", new_text: "bad" }],
        ["trash_file", { path: "notes.txt" }],
        ["move_file", { source_path: "notes.txt", destination_path: "moved.txt" }],
      ] as const) {
        expect((await client.callTool({ name, arguments: args })).isError).toBe(true);
      }
    } finally {
      await Promise.allSettled([client.close(), mcpServer.close()]);
      await processManager.stopAll();
    }
  });

  test("Studio endpoints serve readonlyRoots and manage readonly root transitions", async () => {
    const roRoot = canonicalizePath(makeTempDir("gemination-studio-ro-"));
    const extraRoot = canonicalizePath(makeTempDir("gemination-studio-rw-"));
    mkdirSync(join(roRoot, "sub"));
    writeFileSync(join(roRoot, "notes.txt"), "studio readonly preview\n");
    initGitRepo(roRoot);
    const configDir = makeTempDir("gemination-studio-ro-cfg-");
    const config: GeminationConfig = { ...defaultConfig(), port: 0, roots: [], readonlyRoots: [roRoot] };
    const server = startGeminationHttpServer({
      config, configDir, oauth: new OAuthServer(configDir, config), audit: new AuditLogger(configDir), processManager: new ProcessManager(),
    });
    try {
      const html = await (await fetch(server.studioBaseUrl)).text();
      expect(html).toContain('id="settingsAddRootReadonly"');
      const token = /<meta name="gemination-csrf" content="([a-f0-9]+)">/.exec(html)?.[1];
      if (!token) throw new Error("missing CSRF token");
      const postHeaders = { "Content-Type": "application/json", "X-Gemination-Local-Token": token };
      const postLocal = (path: string, body: unknown) =>
        fetch(`${server.studioBaseUrl}/_local/${path}`, { method: "POST", headers: postHeaders, body: JSON.stringify(body) });

      const status = (await (await fetch(`${server.studioBaseUrl}/_local/status`)).json()) as {
        studioRoots: string[]; config: { roots: string[]; readonlyRoots: string[] }; accounts: { active: string; selected?: string };
      };
      expect(status.studioRoots).toEqual([roRoot]);
      expect(status.config).toMatchObject({ roots: [], readonlyRoots: [roRoot] });

      const filesRes = await fetch(`${server.studioBaseUrl}/_local/files?root=${encodeURIComponent(roRoot)}`);
      expect(filesRes.status).toBe(200);
      expect(JSON.stringify(await filesRes.json())).toContain("notes.txt");

      const contentRes = await fetch(`${server.studioBaseUrl}/_local/file-content?root=${encodeURIComponent(roRoot)}&path=notes.txt`);
      expect(contentRes.status).toBe(200);
      expect(await contentRes.json()).toMatchObject({ ok: true, content: "studio readonly preview\n" });

      const gitRes = await fetch(`${server.studioBaseUrl}/_local/git?root=${encodeURIComponent(roRoot)}`);
      expect(gitRes.status).toBe(200);
      expect(await gitRes.json()).toMatchObject({ ok: true, isGitRepo: true });

      const profile = status.accounts.selected ?? status.accounts.active;
      expect((await postLocal("studio-state", { profile, lastRoot: roRoot })).status).toBe(200);
      expect((await postLocal("context-pack", { root: roRoot, prompt: "Inspect" })).status).toBe(200);

      expect(await (await postLocal("roots", { action: "add", path: extraRoot, readonly: false })).json())
        .toMatchObject({ ok: true, roots: [extraRoot], readonlyRoots: [roRoot] });
      expect(await (await postLocal("roots", { action: "add", path: extraRoot, readonly: true })).json())
        .toMatchObject({ ok: true, roots: [], readonlyRoots: [roRoot, extraRoot] });
      expect(await (await postLocal("roots", { action: "remove", path: extraRoot, readonly: true })).json())
        .toMatchObject({ ok: true, roots: [], readonlyRoots: [roRoot] });
      expect((await postLocal("roots", { action: "remove", path: roRoot, readonly: true })).status).toBe(400);
    } finally {
      await server.stop();
    }
  });

  // `config add-readonly-root` keeps a writable root in `roots`, so a folder can sit in both lists.
  // Studio lists it once, with the read-only badge, and removing it must leave it in neither list.
  test.each([true, false])("Studio remove with readonly %p drops a root listed as both writable and read-only", async (readonly) => {
    const both = canonicalizePath(makeTempDir("gemination-studio-both-"));
    const other = canonicalizePath(makeTempDir("gemination-studio-other-"));
    const configDir = makeTempDir("gemination-studio-both-cfg-");
    const config: GeminationConfig = { ...defaultConfig(), port: 0, roots: [both, other], readonlyRoots: [both] };
    const server = startGeminationHttpServer({
      config, configDir, oauth: new OAuthServer(configDir, config), audit: new AuditLogger(configDir), processManager: new ProcessManager(),
    });
    try {
      const html = await (await fetch(server.studioBaseUrl)).text();
      const token = /<meta name="gemination-csrf" content="([a-f0-9]+)">/.exec(html)?.[1];
      if (!token) throw new Error("missing CSRF token");
      const response = await fetch(`${server.studioBaseUrl}/_local/roots`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Gemination-Local-Token": token },
        body: JSON.stringify({ action: "remove", path: both, readonly }),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ ok: true, roots: [other], readonlyRoots: [] });
      expect(loadConfig(configDir)).toMatchObject({ roots: [other], readonlyRoots: [] });
    } finally {
      await server.stop();
    }
  });

  test("renderOmpSkillMarkdown documents real MCP tools cleanly", () => {
    const skill = renderOmpSkillMarkdown();
    expect(skill).toContain("accounts_status");
    expect(skill).toContain("accounts_wait_ready");
    expect(skill).not.toContain("accounts_list");
    expect(skill).not.toContain("empty-dir");
  });
});
