import { afterEach, beforeAll, beforeEach, describe, expect, type Mock, setSystemTime, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  promises as fsPromises,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { dedicatedDirectory } from "../src/chromium-settings.ts";
import { defaultConfig } from "../src/config.ts";
import { readRecentFileReceipts, withFileReceiptWriter } from "../src/file-receipts.ts";
import { ProcessManager } from "../src/process-manager.ts";
import { AuditLogger } from "../src/security.ts";
import { createGeminationMcpServer } from "../src/tools.ts";
import type { GeminationConfig } from "../src/types.ts";
import { makeMockCli, prepareMockCli, removeMockCliDir } from "./helpers/mock-cli.ts";

beforeAll(prepareMockCli, 120_000);

let workspaceDir: string;
let configDir: string;
let processManager: ProcessManager;

async function connectTestClient(overrides: Partial<GeminationConfig> = {}, clientConfigDir = configDir): Promise<{
  client: Client;
  close: () => Promise<void>;
}> {
  const cfg: GeminationConfig = {
    ...defaultConfig(),
    roots: [realpathSync(workspaceDir)],
    ...overrides,
  };
  const mcpServer = createGeminationMcpServer({
    config: cfg,
    configDir: clientConfigDir,
    defaultCwd: cfg.roots[0]!,
    audit: new AuditLogger(clientConfigDir),
    processManager,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await Promise.all([mcpServer.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    close: async () => {
      await Promise.allSettled([client.close(), mcpServer.close()]);
    },
  };
}

function parseToolJson(result: Awaited<ReturnType<Client["callTool"]>>): Record<string, unknown> {
  const content = (result.content as Array<{ type: string; text?: string }>) ?? [];
  return JSON.parse(content[0]?.text ?? "{}") as Record<string, unknown>;
}

function receiptOperationId(result: Record<string, unknown>): unknown {
  const { receipt } = result;
  return receipt && typeof receipt === "object" && "operationId" in receipt
    ? receipt.operationId
    : undefined;
}

function runFixtureGit(cwd: string, ...args: string[]): void {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.toUpperCase().startsWith("GIT_")) delete env[key];
  }
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = join(workspaceDir, "unused-config");
  env.GIT_TEMPLATE_DIR = "";
  const result = Bun.spawnSync([
    "git", "-c", "user.name=Git Fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgSign=false", ...args,
  ], { cwd, env, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
}

beforeEach(() => {
  workspaceDir = mkdtempSync(join(tmpdir(), "gemination-tools-ws-"));
  configDir = mkdtempSync(join(tmpdir(), "gemination-tools-cfg-"));
  processManager = new ProcessManager();
});

afterEach(() => {
  processManager.stopAll();
  rmSync(workspaceDir, { recursive: true, force: true });
  rmSync(configDir, { recursive: true, force: true });
});

describe("Gemination MCP tools", () => {
  // search_files runs whatever `rg` it finds, and CI runners have none, so these
  // tests install an `rg` that prints the given --json events about files in the
  // searched folder, then exits 2 with ripgrep's message, as ripgrep 15 does.
  async function searchWithFailingRg(pattern: string, events: string, message: string): Promise<Record<string, unknown>> {
    const dir = mkdtempSync(join(tmpdir(), "gemination-mock-rg-"));
    const which = Bun.which;
    let spy: Mock<typeof Bun.which> | undefined;
    let close: (() => Promise<void>) | undefined;
    try {
      const rg = makeMockCli(dir, "rg", `
        import { join } from "node:path";
        const root = process.argv.at(-1);
        const file = name => ({ text: join(root, name) });
        process.stdout.write(${events}.map(event => JSON.stringify(event) + "\\n").join(""));
        process.stderr.write(${JSON.stringify(message + "\n")});
        process.exitCode = 2;
      `);
      spy = spyOn(Bun, "which").mockImplementation((command, options) => command === "rg" ? rg : which(command, options));
      const connected = await connectTestClient();
      close = connected.close;
      return parseToolJson(await connected.client.callTool({ name: "search_files", arguments: { pattern, mode: "content" } }));
    } finally {
      spy?.mockRestore();
      await close?.();
      await removeMockCliDir(dir);
    }
  }

  // Property for #28 over every rg outcome: what search_files returns follows
  // from rg's exit status and output alone. Exit 0 or 1 returns rg's results.
  // Exit 2 returns rg's results once rg printed any --json event (it searched,
  // and some files were unreadable). Only exit 2 with no event, a pattern rg
  // refused, runs the fallback scan, and only in content mode. Any other exit
  // is an error. Before #28 every exit 2 ran the scan, which blocks the server.
  // A timed-out rg is not generated: it takes the 15 s limit.
  test("search_files returns what rg's exit status and output determine, for every rg outcome", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gemination-mock-rg-"));
    const spec = join(dir, "outcome.json");
    const which = Bun.which;
    let spy: Mock<typeof Bun.which> | undefined;
    let close: (() => Promise<void>) | undefined;
    try {
      const rg = makeMockCli(dir, "rg", `
        import { readFileSync } from "node:fs";
        import { join } from "node:path";
        const { exit, files, events, junk } = JSON.parse(readFileSync(${JSON.stringify(spec)}, "utf8"));
        const root = process.argv.at(-1);
        if (process.argv.includes("--files")) {
          process.stdout.write(files.map(name => join(root, name) + "\\n").join(""));
        } else {
          const lines = events.map(event => JSON.stringify(event.type === "match"
            ? { type: "match", data: { path: { text: join(root, event.name) }, lines: { text: "needle\\n" }, line_number: 1 } }
            : event));
          process.stdout.write((junk ? ["not json"] : []).concat(lines).map(line => line + "\\n").join(""));
        }
        process.stderr.write("rg: some message\\n");
        process.exitCode = exit;
      `);
      spy = spyOn(Bun, "which").mockImplementation((command, options) => command === "rg" ? rg : which(command, options));
      const connected = await connectTestClient();
      close = connected.close;
      const client = connected.client;
      for (const name of ["a.txt", "b.txt", "scan-only.txt"]) writeFileSync(join(workspaceDir, name), "needle\n");
      const wrong: string[] = [];
      // Every combination: mode, exit status, which files rg reports, and in
      // content mode whether a summary event ends the output and a non-JSON
      // line precedes it. Files mode prints only paths.
      for (const mode of ["content", "files"] as const) for (const exit of [0, 1, 2, 3])
      for (const reported of [[], ["a.txt"], ["b.txt"], ["a.txt", "b.txt"]])
      for (const summary of mode === "content" ? [false, true] : [false]) for (const junk of mode === "content" ? [false, true] : [false]) {
        const events = [
          ...reported.flatMap(name => [{ type: "begin" }, { type: "match", name }, { type: "end" }]),
          ...(summary ? [{ type: "summary", data: { stats: { searches: reported.length } } }] : []),
        ];
        writeFileSync(spec, JSON.stringify({ exit, files: reported, events, junk }));
        const res = await client.callTool({ name: "search_files", arguments: { pattern: mode === "files" ? "txt" : "needle", mode } });
        const body = parseToolJson(res);
        const observed = res.isError ? String(body.error).replace(/\):.*$/s, ")")
          : (body.results as Array<{ relativePath: string }>).map(result => result.relativePath).sort();
        const expected = exit === 3 ? "rg failed (exit 3)"
          : mode === "content" && exit === 2 && events.length === 0 ? ["a.txt", "b.txt", "scan-only.txt"]
          : reported;
        if (JSON.stringify(observed) !== JSON.stringify(expected)) {
          wrong.push(`${mode} exit ${exit} reported ${reported.join("+") || "none"} summary ${summary} junk ${junk}: ${JSON.stringify(observed)}`);
        }
      }
      expect(wrong).toEqual([]);
    } finally {
      spy?.mockRestore();
      await close?.();
      await removeMockCliDir(dir);
    }
  }, 120_000);

  test("search_files keeps rg's matches when rg could not read some files, without walking the folder", async () => {
    // The walk would also report this file, which rg skipped by its ignore rules.
    writeFileSync(join(workspaceDir, "ignored.txt"), "needle\n");
    writeFileSync(join(workspaceDir, "visible.txt"), "needle\n");
    const res = await searchWithFailingRg("needle", `[
      { type: "begin", data: { path: file("visible.txt") } },
      { type: "match", data: { path: file("visible.txt"), lines: { text: "needle\\n" }, line_number: 1 } },
      { type: "end", data: { path: file("visible.txt") } },
      { type: "summary", data: { stats: { searches: 2, searches_with_match: 1 } } },
    ]`, "rg: unreadable.txt: Resource deadlock avoided (os error 11)");
    expect(res.results).toEqual([expect.objectContaining({ relativePath: "visible.txt", line: 1, text: "needle" })]);
  });

  test("search_files reports no match without walking when rg could read no matching file", async () => {
    // rg prints only its summary when every file it could read lacked the pattern
    // or nothing was left to read, e.g. a glob that selects only evicted files.
    writeFileSync(join(workspaceDir, "ignored.txt"), "needle\n");
    const res = await searchWithFailingRg("needle", `[{ type: "summary", data: { stats: { searches: 0 } } }]`,
      "rg: evicted.txt: Resource deadlock avoided (os error 11)");
    expect(res).toMatchObject({ count: 0, results: [] });
  });

  test("search_files still searches a pattern that rg's regex syntax refuses", async () => {
    // ripgrep refuses a lone "(" and prints no event; the walk matches it literally.
    writeFileSync(join(workspaceDir, "code.txt"), "call(x)\n");
    const res = await searchWithFailingRg("call(", "[]", "rg: regex parse error:\n    (?:call()\n    ^\nerror: unclosed group");
    expect(res.results).toEqual([expect.objectContaining({ relativePath: "code.txt", line: 1, text: "call(x)" })]);
  });

  // ripgrep reads the file RIPGREP_CONFIG_PATH names, one argument per line,
  // before its own arguments unless it is given --no-config. This rg does the
  // same and enters a linked folder only when those arguments include --follow,
  // as ripgrep does. The fallback scan never enters a linked folder.
  test.each(["content", "files"] as const)("search_files ignores the user's ripgrep config, so rg and the fallback scan return the same results (%s)", async mode => {
    const dir = mkdtempSync(join(tmpdir(), "gemination-mock-rg-"));
    const outside = mkdtempSync(join(tmpdir(), "gemination-search-outside-"));
    const which = Bun.which;
    const savedConfig = process.env.RIPGREP_CONFIG_PATH;
    const search = async (rg: string | null) => {
      const spy = spyOn(Bun, "which").mockImplementation((command, options) => command === "rg" ? rg : which(command, options));
      let close: (() => Promise<void>) | undefined;
      try {
        const connected = await connectTestClient();
        close = connected.close;
        const res = parseToolJson(await connected.client.callTool({ name: "search_files", arguments: { pattern: mode === "files" ? "txt" : "needle", mode } }));
        return (res.results as Array<{ relativePath: string }>).map(result => result.relativePath).sort();
      } finally {
        spy.mockRestore();
        await close?.();
      }
    };
    try {
      const rg = makeMockCli(dir, "rg", `
        import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
        import { join } from "node:path";
        const argv = process.argv;
        const config = argv.includes("--no-config") || !process.env.RIPGREP_CONFIG_PATH ? []
          : readFileSync(process.env.RIPGREP_CONFIG_PATH, "utf8").split(/\\r?\\n/).filter(Boolean);
        const follow = [...config, ...argv].includes("--follow");
        const files = [];
        const walk = folder => {
          for (const name of readdirSync(folder)) {
            const full = join(folder, name);
            const linked = lstatSync(full).isSymbolicLink() || realpathSync(full) !== join(realpathSync(folder), name);
            if (linked && !follow) continue;
            if (statSync(full).isDirectory()) walk(full);
            else files.push(full);
          }
        };
        walk(argv.at(-1));
        if (argv.includes("--files")) {
          process.stdout.write(files.map(file => file + "\\n").join(""));
        } else {
          const pattern = argv[argv.indexOf("-e") + 1].toLowerCase();
          for (const file of files) {
            readFileSync(file, "utf8").split("\\n").forEach((line, index) => {
              if (line.toLowerCase().includes(pattern)) process.stdout.write(JSON.stringify({
                type: "match", data: { path: { text: file }, lines: { text: line + "\\n" }, line_number: index + 1 },
              }) + "\\n");
            });
          }
        }
      `);
      writeFileSync(join(workspaceDir, "visible.txt"), "needle\n");
      writeFileSync(join(outside, "linked.txt"), "needle\n");
      symlinkSync(outside, join(workspaceDir, "linked"), process.platform === "win32" ? "junction" : "dir");
      writeFileSync(join(dir, "ripgrep-config"), "--follow\n");
      const walked = await search(null);
      process.env.RIPGREP_CONFIG_PATH = join(dir, "ripgrep-config");
      expect({ walked, rg: await search(rg) }).toEqual({ walked: ["visible.txt"], rg: ["visible.txt"] });
    } finally {
      if (savedConfig === undefined) delete process.env.RIPGREP_CONFIG_PATH;
      else process.env.RIPGREP_CONFIG_PATH = savedConfig;
      rmSync(outside, { recursive: true, force: true });
      await removeMockCliDir(dir);
    }
  }, 30_000);

  // An installed ripgrep, where the host has one (CI runners do not): its
  // ignore files are not its config, so .gitignore inside a repository and
  // .ignore still apply while the user's config does not.
  const installedRg = Bun.which("rg");
  test.if(installedRg !== null)("search_files with the installed ripgrep keeps .gitignore and .ignore rules and ignores the user's config", async () => {
    const outside = mkdtempSync(join(tmpdir(), "gemination-search-outside-"));
    const savedConfig = process.env.RIPGREP_CONFIG_PATH;
    const { client, close } = await connectTestClient();
    try {
      mkdirSync(join(workspaceDir, ".git"));
      writeFileSync(join(workspaceDir, ".gitignore"), "by-git.txt\n");
      writeFileSync(join(workspaceDir, ".ignore"), "by-ignore.txt\n");
      for (const name of ["visible.txt", "by-git.txt", "by-ignore.txt"]) writeFileSync(join(workspaceDir, name), "needle\n");
      writeFileSync(join(outside, "linked.txt"), "needle\n");
      symlinkSync(outside, join(workspaceDir, "linked"), process.platform === "win32" ? "junction" : "dir");
      writeFileSync(join(configDir, "ripgrep-config"), "--follow\n--no-ignore\n");
      process.env.RIPGREP_CONFIG_PATH = join(configDir, "ripgrep-config");
      const found = async (mode: "content" | "files") => {
        const res = parseToolJson(await client.callTool({ name: "search_files", arguments: { pattern: mode === "files" ? "txt" : "needle", mode } }));
        return (res.results as Array<{ relativePath: string }>).map(result => result.relativePath).sort();
      };
      expect({ content: await found("content"), files: await found("files") }).toEqual({ content: ["visible.txt"], files: ["visible.txt"] });
    } finally {
      if (savedConfig === undefined) delete process.env.RIPGREP_CONFIG_PATH;
      else process.env.RIPGREP_CONFIG_PATH = savedConfig;
      await close();
      rmSync(outside, { recursive: true, force: true });
    }
  }, 30_000);

  test.each([
    ["default", false],
    ["fallback", true],
  ] as const)("search_files handles a single regular file path in content and files modes (%s)", async (_label, forceFallback) => {
    const subDir = join(workspaceDir, "nested-parent");
    mkdirSync(subDir, { recursive: true });
    const targetFile = join(subDir, "sample.txt");
    const siblingFile = join(subDir, "sibling.txt");
    writeFileSync(targetFile, "first line\nneedle here\nlast line\n");
    writeFileSync(siblingFile, "needle in sibling\n");
    const realTargetFile = realpathSync(targetFile);

    const which = Bun.which;
    const spy = forceFallback
      ? spyOn(Bun, "which").mockImplementation((command, options) => (command === "rg" ? null : which(command, options)))
      : undefined;
    const { client, close } = await connectTestClient();
    try {
      const contentRaw = await client.callTool({
        name: "search_files",
        arguments: { path: targetFile, pattern: "needle", mode: "content" },
      });
      expect(contentRaw.isError).not.toBe(true);
      const contentRes = parseToolJson(contentRaw);
      expect(contentRes.count).toBe(1);
      expect(contentRes.results).toEqual([
        expect.objectContaining({
          path: realTargetFile,
          relativePath: "sample.txt",
          line: 2,
          text: "needle here",
        }),
      ]);

      const filesMatchRaw = await client.callTool({
        name: "search_files",
        arguments: { path: targetFile, pattern: "sample", mode: "files", glob: "*.txt" },
      });
      expect(filesMatchRaw.isError).not.toBe(true);
      const filesMatchRes = parseToolJson(filesMatchRaw);
      expect(filesMatchRes.count).toBe(1);
      expect(filesMatchRes.results).toEqual([
        { path: realTargetFile, relativePath: "sample.txt" },
      ]);

      const filesGlobMissRaw = await client.callTool({
        name: "search_files",
        arguments: { path: targetFile, pattern: "sample", mode: "files", glob: "*.ts" },
      });
      expect(filesGlobMissRaw.isError).not.toBe(true);
      expect(parseToolJson(filesGlobMissRaw).count).toBe(0);

      const filesParentMissRaw = await client.callTool({
        name: "search_files",
        arguments: { path: targetFile, pattern: "nested-parent", mode: "files" },
      });
      expect(filesParentMissRaw.isError).not.toBe(true);
      expect(parseToolJson(filesParentMissRaw).count).toBe(0);

      const filesMissRaw = await client.callTool({
        name: "search_files",
        arguments: { path: targetFile, pattern: "sibling", mode: "files" },
      });
      expect(filesMissRaw.isError).not.toBe(true);
      const filesMissRes = parseToolJson(filesMissRaw);
      expect(filesMissRes.count).toBe(0);
      expect(filesMissRes.results).toEqual([]);
    } finally {
      spy?.mockRestore();
      await close();
    }
  });

  test("search_files searches a subdirectory and rejects nonexistent or outside-root paths", async () => {
    const subDir = join(workspaceDir, "subdir");
    mkdirSync(subDir, { recursive: true });
    writeFileSync(join(subDir, "alpha.txt"), "needle alpha\n");
    writeFileSync(join(subDir, "beta.txt"), "needle beta\n");
    const outsideDir = mkdtempSync(join(tmpdir(), "gemination-search-outside-"));
    const outsideFile = join(outsideDir, "secret.txt");
    writeFileSync(outsideFile, "needle outside\n");

    const { client, close } = await connectTestClient();
    try {
      const dirContentRaw = await client.callTool({
        name: "search_files",
        arguments: { path: subDir, pattern: "needle", mode: "content" },
      });
      expect(dirContentRaw.isError).not.toBe(true);
      const dirContentRes = parseToolJson(dirContentRaw);
      expect(dirContentRes.count).toBe(2);
      const relPaths = (dirContentRes.results as Array<{ relativePath: string }>).map((r) => r.relativePath).sort();
      expect(relPaths).toEqual(["alpha.txt", "beta.txt"]);

      const dirFilesRaw = await client.callTool({
        name: "search_files",
        arguments: { path: subDir, pattern: "alpha", mode: "files" },
      });
      expect(dirFilesRaw.isError).not.toBe(true);
      const dirFilesRes = parseToolJson(dirFilesRaw);
      expect(dirFilesRes.count).toBe(1);
      expect(dirFilesRes.results).toEqual([
        { path: realpathSync(join(subDir, "alpha.txt")), relativePath: "alpha.txt" },
      ]);

      const missingRaw = await client.callTool({
        name: "search_files",
        arguments: { path: join(workspaceDir, "does-not-exist.txt"), pattern: "needle", mode: "content" },
      });
      expect(missingRaw.isError).toBe(true);
      const missingBody = parseToolJson(missingRaw);
      expect(String(missingBody.error)).toMatch(/not exist|ENOENT/i);

      const outsideRaw = await client.callTool({
        name: "search_files",
        arguments: { path: outsideFile, pattern: "needle", mode: "content" },
      });
      expect(outsideRaw.isError).toBe(true);
      const outsideBody = parseToolJson(outsideRaw);
      expect(String(outsideBody.error)).toMatch(/Access denied|outside allowed workspace roots/i);
    } finally {
      await close();
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  test("filesystem read/write/edit/search/list tools work end-to-end", async () => {
    const { client, close } = await connectTestClient();
    try {
      const info = parseToolJson(await client.callTool({ name: "local_info", arguments: {} }));
      expect(info.name).toBe("gemination");

      const writeRes = parseToolJson(
        await client.callTool({
          name: "write_file",
          arguments: { path: "notes/hello.txt", content: "line1\nneedle here\nline3\n" },
        }),
      );
      expect(writeRes.bytesWritten).toBeGreaterThan(0);

      const editRes = parseToolJson(
        await client.callTool({
          name: "edit_file",
          arguments: { path: "notes/hello.txt", target: "needle here", replacement: "updated needle" },
        }),
      );
      expect(editRes.replacements).toBe(1);

      const readRes = parseToolJson(
        await client.callTool({
          name: "read_file",
          arguments: { path: "notes/hello.txt", startLine: 1, endLine: 3 },
        }),
      );
      expect(String(readRes.content)).toContain("updated needle");

      // Binary file rejection
      writeFileSync(join(workspaceDir, "bin.dat"), new Uint8Array([0, 1, 2, 0, 255]));
      const binRes = await client.callTool({ name: "read_file", arguments: { path: "bin.dat" } });
      expect(binRes.isError).toBe(true);

      const searchContent = parseToolJson(
        await client.callTool({
          name: "search_files",
          arguments: { pattern: "updated needle", mode: "content" },
        }),
      );
      expect(searchContent.count).toBe(1);

      const searchFiles = parseToolJson(
        await client.callTool({
          name: "search_files",
          arguments: { pattern: "hello\\.txt", mode: "files" },
        }),
      );
      expect(searchFiles.count).toBe(1);

      const listRes = parseToolJson(
        await client.callTool({
          name: "list_directory",
          arguments: { recursive: true },
        }),
      );
      expect(listRes.count).toBeGreaterThanOrEqual(2);
    } finally {
      await close();
    }
  });

  test("file receipt for an identical overwrite preserves the file's mtime", async () => {
    const path = join(workspaceDir, "unchanged.txt");
    const content = "unchanged\n";
    writeFileSync(path, content);
    utimesSync(path, 1_700_000_000, 1_700_000_000);
    const mtime = statSync(path).mtimeMs;
    const { client, close } = await connectTestClient();
    try {
      const result = parseToolJson(await client.callTool({
        name: "write_file",
        arguments: { path: "unchanged.txt", content },
      }));

      expect(statSync(path).mtimeMs).toBe(mtime);
      expect(result).toMatchObject({ bytesWritten: 0, receipt: { changed: false } });
    } finally {
      await close();
    }
  });

  test("file receipt skips a repeated append after reopening the tools", async () => {
    const path = join(workspaceDir, "append.txt");
    writeFileSync(path, "start\n");
    const append = { name: "write_file", arguments: { path: "append.txt", content: "next\n", append: true } };
    const initial = await connectTestClient();
    const originalReceiptId = await initial.client.callTool(append)
      .then((result) => receiptOperationId(parseToolJson(result)))
      .finally(initial.close);
    const restarted = await connectTestClient();
    try {
      const result = parseToolJson(await restarted.client.callTool(append));

      expect(readFileSync(path)).toEqual(Buffer.from("start\nnext\n"));
      expect(originalReceiptId).toEqual(expect.any(String));
      expect(result).toMatchObject({
        bytesWritten: 0,
        append: true,
        receipt: { changed: false, duplicateOf: originalReceiptId },
      });
    } finally {
      await restarted.close();
    }
  });

  test("file receipt identifies a repeated empty append to an existing file", async () => {
    const path = join(workspaceDir, "append.txt");
    writeFileSync(path, "start\n");
    const append = { name: "write_file", arguments: { path: "append.txt", content: "", append: true } };
    const { client, close } = await connectTestClient();
    try {
      const first = parseToolJson(await client.callTool(append));
      const originalReceiptId = receiptOperationId(first);

      const result = parseToolJson(await client.callTool(append));

      expect(originalReceiptId).toEqual(expect.any(String));
      expect(result).toMatchObject({ receipt: { changed: false, duplicateOf: originalReceiptId } });
    } finally {
      await close();
    }
  });

  test("file receipt hashes the full bytes after a distinct second append", async () => {
    const path = join(workspaceDir, "append.bin");
    const prefix = Buffer.from([0xff, 0x00, 0xab]);
    writeFileSync(path, prefix);
    const { client, close } = await connectTestClient();
    try {
      await client.callTool({ name: "write_file", arguments: { path: "append.bin", content: "first\n", append: true } });
      const previousBytes = readFileSync(path);

      const result = parseToolJson(await client.callTool({
        name: "write_file",
        arguments: { path: "append.bin", content: "café\n", append: true },
      }));

      const finalBytes = readFileSync(path);
      expect(finalBytes).toEqual(Buffer.concat([prefix, Buffer.from("first\ncafé\n")]));
      expect(result).toMatchObject({
        receipt: {
          beforeSha256: createHash("sha256").update(previousBytes).digest("hex"),
          afterSha256: createHash("sha256").update(finalBytes).digest("hex"),
          bytes: finalBytes.length,
          changed: true,
        },
      });
    } finally {
      await close();
    }
  });

  test("file receipt allows repeating an append after the file content changes", async () => {
    const path = join(workspaceDir, "log.txt");
    const append = { name: "write_file", arguments: { path: "log.txt", content: "entry\n", append: true } };
    const { client, close } = await connectTestClient();
    try {
      await client.callTool(append);
      writeFileSync(path, "replaced\n");

      const result = parseToolJson(await client.callTool(append));

      expect(readFileSync(path, "utf8")).toBe("replaced\nentry\n");
      expect(result).toMatchObject({ receipt: { changed: true } });
    } finally {
      await close();
    }
  });

  test("file receipt does not repeat an append whose final receipt was lost", async () => {
    const path = join(workspaceDir, "log.txt");
    const ledgerPath = join(configDir, "file-receipts.jsonl");
    const append = { name: "write_file", arguments: { path: "log.txt", content: "entry\n", append: true } };
    const { client, close } = await connectTestClient();
    try {
      const first = receiptOperationId(parseToolJson(await client.callTool(append)));
      // Keep only the pending record, as if the process died before completing the receipt.
      writeFileSync(ledgerPath, `${readFileSync(ledgerPath, "utf8").split("\n")[0]}\n`);

      const retry = parseToolJson(await client.callTool(append));

      expect(readFileSync(path, "utf8")).toBe("entry\n");
      expect(first).toEqual(expect.any(String));
      expect(retry).toMatchObject({ receipt: { changed: false, duplicateOf: first } });
      // The retry completes the original operation instead of leaving it unfinished.
      expect<unknown>(readRecentFileReceipts(configDir, 2)).toEqual([
        retry.receipt,
        expect.objectContaining({ operationId: first, changed: true }),
      ]);
    } finally {
      await close();
    }
  });

  test.each(["completed", "unfinished"])("file receipt deduplicates a %s append retried through another profile", async (state) => {
    const profileDir = join(configDir, "profiles", "second");
    const origin = await connectTestClient();
    const resumed = await connectTestClient({}, profileDir);
    try {
      const append = { name: "write_file", arguments: { path: "shared.txt", content: "entry\n", append: true } };
      const first = parseToolJson(await origin.client.callTool(append));
      if (state === "unfinished") {
        const ledger = join(configDir, "file-receipts.jsonl");
        writeFileSync(ledger, `${readFileSync(ledger, "utf8").split("\n")[0]}\n`);
      }

      const retry = parseToolJson(await resumed.client.callTool(append));

      expect(readFileSync(join(workspaceDir, "shared.txt"), "utf8")).toBe("entry\n");
      expect(retry).toMatchObject({ receipt: { changed: false, duplicateOf: receiptOperationId(first) } });
      expect(readRecentFileReceipts(configDir, 5)).toEqual([
        expect.objectContaining({ operationId: receiptOperationId(first), changed: true, beforeSha256: null, bytes: 6 }),
      ]);
      expect<unknown>(readRecentFileReceipts(profileDir, 5)).toEqual([retry.receipt]);
    } finally {
      await Promise.all([origin.close(), resumed.close()]);
    }
  });

  test("file receipt refuses a different profile's changes after an unfinished partial append", async () => {
    const path = join(workspaceDir, "shared.txt");
    const ledger = join(configDir, "file-receipts.jsonl");
    const origin = await connectTestClient();
    const resumed = await connectTestClient({}, join(configDir, "profiles", "second"));
    try {
      const append = { name: "write_file", arguments: { path: "shared.txt", content: "entry\n", append: true } };
      writeFileSync(path, "start\n");
      await origin.client.callTool(append);
      writeFileSync(ledger, `${readFileSync(ledger, "utf8").split("\n")[0]}\n`);
      writeFileSync(path, "start\nent");

      const result = await resumed.client.callTool(append);

      expect(result.isError).toBe(true);
      expect(readFileSync(path, "utf8")).toBe("start\nent");
    } finally {
      await Promise.all([origin.close(), resumed.close()]);
    }
  });

  test("file receipt recovers a legacy named profile's pending append and keeps its Studio history", async () => {
    const path = realpathSync(workspaceDir);
    const target = join(path, "shared.txt");
    const originDir = join(configDir, "profiles", "first");
    const resumedDir = join(configDir, "profiles", "second");
    const content = "saved entry\n";
    const digest = createHash("sha256").update(content).digest("hex");
    const originalId = "legacy-operation";
    const legacy = {
      operationId: originalId, tool: "write_file", path: target, beforeSha256: null,
      afterSha256: digest, bytes: Buffer.byteLength(content), changed: true, at: "2026-01-01T00:00:00.000Z",
      request: { kind: "append", contentSha256: digest }, pending: true,
    };
    mkdirSync(originDir, { recursive: true });
    writeFileSync(join(originDir, "file-receipts.jsonl"), `${JSON.stringify(legacy)}\n`);
    writeFileSync(target, content);
    const resumed = await connectTestClient({}, resumedDir);
    try {
      const result = parseToolJson(await resumed.client.callTool({
        name: "write_file", arguments: { path: "shared.txt", content, append: true },
      }));

      expect(readFileSync(target, "utf8")).toBe(content);
      expect(result).toMatchObject({ receipt: { changed: false, duplicateOf: originalId } });
      expect(readRecentFileReceipts(originDir, 5).map(({ operationId }) => operationId)).toEqual([originalId]);
      expect<unknown>(readRecentFileReceipts(resumedDir, 5).map(({ operationId }) => operationId)).toEqual([receiptOperationId(result)]);
      expect(readRecentFileReceipts(configDir, 5)).toEqual([]);
    } finally {
      await resumed.close();
    }
  });

  test("file receipt records the pending operation before the file changes", () => {
    const ledgerPath = join(configDir, "file-receipts.jsonl");
    const path = join(workspaceDir, "log.txt");
    const sha = createHash("sha256").update("A").digest("hex");
    let ledgerAtMutation = "";
    const receipt = withFileReceiptWriter(configDir, (record) => record({
      tool: "write_file",
      path,
      beforeSha256: null,
      afterSha256: sha,
      bytes: 1,
      changed: true,
    }, { kind: "append", contentSha256: sha }, () => {
      ledgerAtMutation = readFileSync(ledgerPath, "utf8");
      writeFileSync(path, "A");
    }));

    const lines = ledgerAtMutation.split("\n").filter(Boolean).map((line) => JSON.parse(line) as unknown);
    expect(lines).toEqual([expect.objectContaining({ operationId: receipt.operationId, pending: true })]);
  });

  test("file receipt does not repeat an append whose final receipt was lost after ten minutes", async () => {
    const path = join(workspaceDir, "log.txt");
    const ledgerPath = join(configDir, "file-receipts.jsonl");
    const append = { name: "write_file", arguments: { path: "log.txt", content: "entry\n", append: true } };
    const { client, close } = await connectTestClient();
    try {
      setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
      const first = receiptOperationId(parseToolJson(await client.callTool(append)));
      writeFileSync(ledgerPath, `${readFileSync(ledgerPath, "utf8").split("\n")[0]}\n`);

      setSystemTime(new Date("2026-01-01T00:11:00.000Z"));
      const retry = parseToolJson(await client.callTool(append));

      expect(readFileSync(path, "utf8")).toBe("entry\n");
      expect(retry).toMatchObject({ receipt: { changed: false, duplicateOf: first } });
    } finally {
      setSystemTime();
      await close();
    }
  });

  test("file receipt runs the append retry window from the recovery of an unfinished append", async () => {
    const path = join(workspaceDir, "log.txt");
    const ledgerPath = join(configDir, "file-receipts.jsonl");
    const append = { name: "write_file", arguments: { path: "log.txt", content: "entry\n", append: true } };
    const { client, close } = await connectTestClient();
    try {
      setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
      const first = receiptOperationId(parseToolJson(await client.callTool(append)));
      writeFileSync(ledgerPath, `${readFileSync(ledgerPath, "utf8").split("\n")[0]}\n`);

      setSystemTime(new Date("2026-01-01T01:00:00.000Z"));
      const recovered = parseToolJson(await client.callTool(append));
      setSystemTime(new Date("2026-01-01T01:09:00.000Z"));
      const retry = parseToolJson(await client.callTool(append));
      expect(readFileSync(path, "utf8")).toBe("entry\n");

      setSystemTime(new Date("2026-01-01T01:10:01.000Z"));
      const later = parseToolJson(await client.callTool(append));

      expect(recovered).toMatchObject({ receipt: { changed: false, duplicateOf: first } });
      expect(retry).toMatchObject({ receipt: { changed: false, duplicateOf: first } });
      expect(later).toMatchObject({ receipt: { changed: true } });
      expect(readFileSync(path, "utf8")).toBe("entry\nentry\n");
    } finally {
      setSystemTime();
      await close();
    }
  });

  test("file receipt refuses to change a file that an unfinished append left partway", async () => {
    const path = join(workspaceDir, "log.txt");
    const ledgerPath = join(configDir, "file-receipts.jsonl");
    writeFileSync(path, "start\n");
    const append = { name: "write_file", arguments: { path: "log.txt", content: "entry\n", append: true } };
    const { client, close } = await connectTestClient();
    try {
      await client.callTool(append);
      // Keep only the pending record and half of the appended bytes, as if the process died mid-append.
      writeFileSync(ledgerPath, `${readFileSync(ledgerPath, "utf8").split("\n")[0]}\n`);
      writeFileSync(path, "start\nent");

      const retry = await client.callTool(append);
      const edit = await client.callTool({ name: "edit_file", arguments: { path: "log.txt", target: "ent", replacement: "x" } });

      expect(retry.isError).toBe(true);
      expect(edit.isError).toBe(true);
      expect(readFileSync(path, "utf8")).toBe("start\nent");

      await client.callTool({ name: "write_file", arguments: { path: "log.txt", content: "start\n" } });
      const afterOverwrite = parseToolJson(await client.callTool(append));

      expect(readFileSync(path, "utf8")).toBe("start\nentry\n");
      expect(afterOverwrite).toMatchObject({ receipt: { changed: true } });
    } finally {
      await close();
    }
  });

  test("file receipt refuses to recreate a file removed after an unfinished append", async () => {
    const path = join(workspaceDir, "log.txt");
    const ledgerPath = join(configDir, "file-receipts.jsonl");
    writeFileSync(path, "start\n");
    const append = { name: "write_file", arguments: { path: "log.txt", content: "entry\n", append: true } };
    const { client, close } = await connectTestClient();
    try {
      await client.callTool(append);
      writeFileSync(ledgerPath, `${readFileSync(ledgerPath, "utf8").split("\n")[0]}\n`);
      rmSync(path);

      const retry = await client.callTool(append);

      expect(retry.isError).toBe(true);
      expect(existsSync(path)).toBe(false);

      await client.callTool({ name: "write_file", arguments: { path: "log.txt", content: "start\n" } });
      const afterOverwrite = parseToolJson(await client.callTool(append));

      expect(readFileSync(path, "utf8")).toBe("start\nentry\n");
      expect(afterOverwrite).toMatchObject({ receipt: { changed: true } });
    } finally {
      await close();
    }
  });

  test("file receipt retries an unfinished append to a new file that is still missing", async () => {
    const path = join(workspaceDir, "log.txt");
    const ledgerPath = join(configDir, "file-receipts.jsonl");
    const append = { name: "write_file", arguments: { path: "log.txt", content: "entry\n", append: true } };
    const { client, close } = await connectTestClient();
    try {
      await client.callTool(append);
      // The pending record started from a missing file, and the file is missing again.
      writeFileSync(ledgerPath, `${readFileSync(ledgerPath, "utf8").split("\n")[0]}\n`);
      rmSync(path);

      const retry = parseToolJson(await client.callTool(append));

      expect(readFileSync(path, "utf8")).toBe("entry\n");
      expect(retry).toMatchObject({ receipt: { beforeSha256: null, changed: true } });
    } finally {
      await close();
    }
  });

  test("file receipt allows an append that matches an older append after an overwrite", async () => {
    const path = join(workspaceDir, "log.txt");
    writeFileSync(path, "");
    const append = (content: string) => ({ name: "write_file", arguments: { path: "log.txt", content, append: true } });
    const { client, close } = await connectTestClient();
    try {
      await client.callTool(append("A"));
      await client.callTool(append("B"));
      await client.callTool({ name: "write_file", arguments: { path: "log.txt", content: "A" } });

      const result = parseToolJson(await client.callTool(append("A")));

      expect(readFileSync(path, "utf8")).toBe("AA");
      expect(result).toMatchObject({ receipt: { changed: true } });
    } finally {
      await close();
    }
  });

  test("file receipt allows repeating an append after ten minutes", async () => {
    const append = { name: "write_file", arguments: { path: "log.txt", content: "entry\n", append: true } };
    const { client, close } = await connectTestClient();
    try {
      setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
      await client.callTool(append);

      setSystemTime(new Date("2026-01-01T00:10:01.000Z"));
      const result = parseToolJson(await client.callTool(append));

      expect(readFileSync(join(workspaceDir, "log.txt"), "utf8")).toBe("entry\nentry\n");
      expect(result).toMatchObject({ receipt: { changed: true } });
    } finally {
      setSystemTime();
      await close();
    }
  });

  test.each([
    ["the target disappears", "updated"],
    ["the target remains", "original updated"],
    ["the target appears twice", "original original"],
  ])("file receipt suppresses a repeated edit when %s", async (_condition, replacement) => {
    const path = join(workspaceDir, "edit.txt");
    writeFileSync(path, "original\n");
    const { client, close } = await connectTestClient();
    try {
      const edit = { name: "edit_file", arguments: { path: "edit.txt", target: "original", replacement } };
      const first = await client.callTool(edit);
      const originalReceiptId = receiptOperationId(parseToolJson(first));
      const retry = await client.callTool(edit);

      expect(retry.isError).not.toBe(true);
      expect(readFileSync(path, "utf8")).toBe(`${replacement}\n`);
      expect(originalReceiptId).toEqual(expect.any(String));
      expect(parseToolJson(retry)).toMatchObject({
        replacements: 0,
        receipt: { changed: false, duplicateOf: originalReceiptId },
      });
    } finally {
      await close();
    }
  });

  test("file receipt treats replaceAll as a distinct edit request", async () => {
    const path = join(workspaceDir, "edit.txt");
    writeFileSync(path, "original\n");
    const { client, close } = await connectTestClient();
    try {
      const args = { path: "edit.txt", target: "original", replacement: "original original" };
      await client.callTool({ name: "edit_file", arguments: args });

      const result = parseToolJson(await client.callTool({
        name: "edit_file", arguments: { ...args, replaceAll: true },
      }));

      expect(result).toMatchObject({ replacements: 2, receipt: { changed: true } });
      expect(readFileSync(path, "utf8")).toBe("original original original original\n");
    } finally {
      await close();
    }
  });

  test("file receipt ledger returns the newest valid entries after a malformed partial row", async () => {
    const { client, close } = await connectTestClient();
    try {
      const ledgerPath = join(configDir, "file-receipts.jsonl");
      const first = parseToolJson(await client.callTool({ name: "write_file", arguments: { path: "first.txt", content: "first" } }));
      const second = parseToolJson(await client.callTool({
        name: "write_file",
        arguments: { path: "résumé.txt", content: "second", append: true },
      }));
      appendFileSync(ledgerPath, `${"!".repeat(70 * 1024)}\n{}\n{"operationId":`);

      const third = parseToolJson(await client.callTool({
        name: "write_file",
        arguments: { path: "third.txt", content: "third" },
      }));

      expect<unknown>(readRecentFileReceipts(configDir, 2)).toEqual([third.receipt, second.receipt]);
      expect<unknown>(readRecentFileReceipts(configDir, 1, ({ path }) => path.endsWith("first.txt"))).toEqual([first.receipt]);
      if (process.platform !== "win32") expect(statSync(ledgerPath).mode & 0o777).toBe(0o600);
    } finally {
      await close();
    }
  });

  test("file receipt ledger finds a selected receipt behind more than a mebibyte of other paths", async () => {
    const { client, close } = await connectTestClient();
    try {
      const selected = parseToolJson(await client.callTool({ name: "write_file", arguments: { path: "kept.txt", content: "kept" } }));
      const other = JSON.stringify({
        operationId: "other-root-operation",
        tool: "write_file",
        path: join(configDir, "other-root", "file.txt"),
        beforeSha256: null,
        afterSha256: "0".repeat(64),
        bytes: 1,
        changed: true,
        at: new Date().toISOString(),
      });
      appendFileSync(join(configDir, "file-receipts.jsonl"), `${other}\n`.repeat(Math.ceil((1024 * 1024) / other.length) + 1));

      expect<unknown>(readRecentFileReceipts(configDir, 1, ({ path }) => path.endsWith("kept.txt"))).toEqual([selected.receipt]);
    } finally {
      await close();
    }
  });

  test("file receipt ID and changed flag appear in the masked audit summary", async () => {
    const path = "Bearer fixture-audit-value.txt";
    const { client, close } = await connectTestClient();
    try {
      const result = parseToolJson(await client.callTool({
        name: "write_file",
        arguments: { path, content: "content\n" },
      }));

      const operationId = receiptOperationId(result);
      expect(operationId).toEqual(expect.any(String));
      const [event] = new AuditLogger(configDir).readRecent(1);
      expect(event?.summary).toContain(`receipt=${String(operationId).slice(0, 8)} changed=true`);
      expect(event?.summary).not.toContain("fixture-audit-value");
    } finally {
      await close();
    }
  });

  test("file receipt failure leaves the target untouched when the ledger cannot be opened", async () => {
    const path = join(workspaceDir, "create.txt");
    mkdirSync(join(configDir, "file-receipts.jsonl"));
    const { client, close } = await connectTestClient();
    try {
      const result = await client.callTool({
        name: "write_file",
        arguments: { path: "create.txt", content: "first append", append: true },
      });

      expect(result.isError).toBe(true);
      expect(existsSync(path)).toBe(false);
    } finally {
      await close();
    }
  });

  test.skipIf(process.platform === "win32")("file receipt ledger read refuses a FIFO without waiting for a writer", () => {
    const ledgerPath = join(configDir, "file-receipts.jsonl");
    expect(Bun.spawnSync(["mkfifo", ledgerPath]).exitCode).toBe(0);
    // A blocking open would hang this process, so read in a child with a deadline.
    const script = `import { readRecentFileReceipts } from ${JSON.stringify(join(import.meta.dir, "../src/file-receipts.ts"))};
try { readRecentFileReceipts(process.env.TEST_CONFIG_DIR, 20); console.log("read"); } catch (error) { console.log(error.message); }`;
    const result = Bun.spawnSync([process.execPath, "--no-env-file", "-e", script], {
      env: { ...process.env, TEST_CONFIG_DIR: configDir },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 4_000,
    });

    expect(result.stdout.toString().trim()).toBe("The file receipt ledger is not a regular file");
  });

  test.skipIf(process.platform === "win32")("file receipt lock refuses a FIFO without waiting for a writer", () => {
    expect(Bun.spawnSync(["mkfifo", join(configDir, "file-receipts.jsonl.lock")]).exitCode).toBe(0);
    // A blocking open would hang this process, so record in a child with a deadline.
    const script = `import { withFileReceiptWriter } from ${JSON.stringify(join(import.meta.dir, "../src/file-receipts.ts"))};
try { withFileReceiptWriter(process.env.TEST_CONFIG_DIR, () => undefined); console.log("locked"); } catch (error) { console.log(error.message); }`;
    const result = Bun.spawnSync([process.execPath, "--no-env-file", "-e", script], {
      env: { ...process.env, TEST_CONFIG_DIR: configDir },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 4_000,
    });

    expect(result.stdout.toString().trim()).toBe("The file receipt lock is not a regular file");
  });

  test("file receipt makes a second profile's write to the same file wait for the first", () => {
    const path = join(workspaceDir, "log.txt");
    const profileDir = join(configDir, "profiles", "second");
    // The child is stopped at the deadline if it waits for the first write, as it should.
    const script = `import { appendFileSync } from "node:fs";
import { withFileReceiptWriter } from ${JSON.stringify(join(import.meta.dir, "../src/file-receipts.ts"))};
withFileReceiptWriter(process.env.TEST_CONFIG_DIR, (record) => record({
  tool: "write_file", path: process.env.TEST_PATH, beforeSha256: null, afterSha256: "0".repeat(64), bytes: 1, changed: true,
}, undefined, () => appendFileSync(process.env.TEST_PATH, "B")));
console.log("written");`;
    let child = "";
    const receipt = withFileReceiptWriter(configDir, (record) => record({
      tool: "write_file",
      path,
      beforeSha256: null,
      afterSha256: createHash("sha256").update("A").digest("hex"),
      bytes: 1,
      changed: true,
    }, undefined, () => {
      appendFileSync(path, "A");
      child = Bun.spawnSync([process.execPath, "--no-env-file", "-e", script], {
        env: { ...process.env, TEST_CONFIG_DIR: profileDir, TEST_PATH: path },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 1_500,
      }).stdout.toString();
    }));

    expect(child).not.toContain("written");
    expect(readFileSync(path, "utf8")).toBe("A");
    expect(receipt.afterSha256).toBe(createHash("sha256").update("A").digest("hex"));
  });

  test("file receipt is not recorded when the file holds other bytes after the write", () => {
    const path = join(workspaceDir, "log.txt");
    expect(() => withFileReceiptWriter(configDir, (record) => record({
      tool: "write_file",
      path,
      beforeSha256: null,
      afterSha256: createHash("sha256").update("A").digest("hex"),
      bytes: 1,
      changed: true,
    }, undefined, () => writeFileSync(path, "AB")))).toThrow(/changed while this write was in progress/);

    expect(readRecentFileReceipts(configDir, 5)).toEqual([]);
  });

  test("run_command, background process lifecycle, and git_inspect", async () => {
    const { client, close } = await connectTestClient();
    try {
      await client.callTool({
        name: "write_file",
        arguments: {
          path: "_run_helper.mjs",
          content: [
            'console.log("hello-stdout");',
            'console.error("hello-stderr");',
          ].join("\n"),
        },
      });
      await client.callTool({
        name: "write_file",
        arguments: {
          path: "_bg_helper.mjs",
          content: [
            'console.log("bg-ready");',
            "setInterval(() => {}, 1000);",
          ].join("\n"),
        },
      });
      await client.callTool({
        name: "write_file",
        arguments: {
          path: "_git_init.mjs",
          content: [
            'import { writeFileSync } from "node:fs";',
            'const run = (cmd) => {',
            '  const res = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });',
            '  if (res.exitCode !== 0) throw new Error(Buffer.from(res.stderr).toString("utf8"));',
            "};",
            'run(["git", "init"]);',
            'run(["git", "config", "user.email", "test@example.com"]);',
            'run(["git", "config", "user.name", "test"]);',
            'writeFileSync("a.txt", "a\\n", "utf8");',
            'run(["git", "add", "a.txt"]);',
            'run(["git", "commit", "-m", "init"]);',
          ].join("\n"),
        },
      });

      const cmdRes = parseToolJson(
        await client.callTool({
          name: "run_command",
          arguments: { command: "bun _run_helper.mjs" },
        }),
      );
      expect(cmdRes.exitCode).toBe(0);
      expect(String(cmdRes.stdout)).toContain("hello-stdout");
      expect(String(cmdRes.stderr)).toContain("hello-stderr");

      const started = parseToolJson(
        await client.callTool({
          name: "start_process",
          arguments: { command: "bun _bg_helper.mjs" },
        }),
      );
      const procId = String(started.id);
      let polled: Record<string, unknown> = {};
      const pollDeadline = Date.now() + 10_000;
      while (Date.now() < pollDeadline) {
        polled = parseToolJson(
          await client.callTool({
            name: "poll_process",
            arguments: { id: procId },
          }),
        );
        if (String(polled.stdoutChunk ?? "").includes("bg-ready")) break;
        await Bun.sleep(40);
      }
      expect(String(polled.stdoutChunk)).toContain("bg-ready");

      const listed = parseToolJson(await client.callTool({ name: "list_processes", arguments: {} }));
      expect((listed.processes as Array<{ id: string }>).some((p) => p.id === procId)).toBe(true);

      const stopped = parseToolJson(
        await client.callTool({ name: "stop_process", arguments: { id: procId } }),
      );
      expect(stopped.status).toBe("killed");

      // Initialize git repo and inspect
      const gitSetupRes = parseToolJson(
        await client.callTool({
          name: "run_command",
          arguments: { command: "bun _git_init.mjs" },
        }),
      );
      expect(gitSetupRes.exitCode).toBe(0);
      const gitStatus = parseToolJson(
        await client.callTool({ name: "git_inspect", arguments: { action: "status" } }),
      );
      expect(gitStatus.exitCode).toBe(0);
      const gitLog = parseToolJson(
        await client.callTool({ name: "git_inspect", arguments: { action: "log", limit: 5 } }),
      );
      expect(String(gitLog.stdout)).toContain("init");
    } finally {
      await close();
    }
  });

  test("wait_process handles early exit, untilPattern match, and timeout", async () => {
    const { client, close } = await connectTestClient();
    try {
      // 1. Happy path: early exit
      const exitProc = parseToolJson(
        await client.callTool({
          name: "start_process",
          arguments: { command: "bun -e 'console.log(\"done-early\")'" },
        }),
      );
      const exitWaitRaw = await client.callTool({
        name: "wait_process",
        arguments: { id: String(exitProc.id), timeoutMs: 5_000 },
      });
      expect(exitWaitRaw.isError).not.toBe(true);
      const exitWait = parseToolJson(exitWaitRaw);
      expect(exitWait.waitReason).toBe("exited");
      expect((exitWait.info as { status: string; exitCode: number }).status).toBe("exited");
      expect((exitWait.info as { status: string; exitCode: number }).exitCode).toBe(0);
      expect(String(exitWait.stdoutChunk)).toContain("done-early");

      // 2. untilPattern match path
      const patternProc = parseToolJson(
        await client.callTool({
          name: "start_process",
          arguments: {
            command: "bun -e 'setTimeout(() => console.log(\"SERVER_READY:3000\"), 80); setTimeout(() => {}, 10000);'",
          },
        }),
      );
      const patternId = String(patternProc.id);
      try {
        const patternWaitRaw = await client.callTool({
          name: "wait_process",
          arguments: { id: patternId, timeoutMs: 5_000, untilPattern: "SERVER_READY:\\d+" },
        });
        expect(patternWaitRaw.isError).not.toBe(true);
        const patternWait = parseToolJson(patternWaitRaw);
        expect(patternWait.waitReason).toBe("pattern_matched");
        expect(patternWait.matchedPattern).toBe("SERVER_READY:\\d+");
        expect(String(patternWait.stdoutChunk)).toContain("SERVER_READY:3000");
      } finally {
        await client.callTool({ name: "stop_process", arguments: { id: patternId, force: true } });
      }

      // 3. timeout path
      const slowProc = parseToolJson(
        await client.callTool({
          name: "start_process",
          arguments: { command: "bun -e 'setTimeout(() => {}, 10000)'" },
        }),
      );
      const slowId = String(slowProc.id);
      try {
        const timeoutWaitRaw = await client.callTool({
          name: "wait_process",
          arguments: { id: slowId, timeoutMs: 500 },
        });
        expect(timeoutWaitRaw.isError).not.toBe(true);
        const timeoutWait = parseToolJson(timeoutWaitRaw);
        expect(timeoutWait.waitReason).toBe("timeout");
        expect((timeoutWait.info as { status: string }).status).toBe("running");
      } finally {
        await client.callTool({ name: "stop_process", arguments: { id: slowId, force: true } });
      }
    } finally {
      await close();
    }
  });

  test("run_command blocks standalone sleep >= 10s but allows short sleep and compound sleep commands", async () => {
    const { client, close } = await connectTestClient();
    try {
      const started = Date.now();
      const blockedRaw = await client.callTool({
        name: "run_command",
        arguments: { command: "sleep 45" },
      });
      const elapsedMs = Date.now() - started;
      expect(blockedRaw.isError).toBe(true);
      expect(elapsedMs).toBeLessThan(50);
      const blockedBody = parseToolJson(blockedRaw);
      expect(String(blockedBody.error)).toContain("wait_process");

      const blockedUnitRaw = await client.callTool({
        name: "run_command",
        arguments: { command: "sleep 1m" },
      });
      expect(blockedUnitRaw.isError).toBe(true);
      expect(String(parseToolJson(blockedUnitRaw).error)).toContain("wait_process");

      const shortRaw = await client.callTool({
        name: "run_command",
        arguments: { command: "sleep 2" },
      });
      expect(shortRaw.isError).not.toBe(true);
      const shortBody = parseToolJson(shortRaw);
      expect(shortBody.exitCode).toBe(0);

      const compoundRaw = await client.callTool({
        name: "run_command",
        arguments: { command: "echo a && sleep 1 && echo b" },
      });
      expect(compoundRaw.isError).not.toBe(true);
      const compoundBody = parseToolJson(compoundRaw);
      expect(compoundBody.exitCode).toBe(0);
      expect(String(compoundBody.stdout)).toContain("a");
      expect(String(compoundBody.stdout)).toContain("b");
    } finally {
      await close();
    }
  });

  test("a running MCP client keeps folder approvals pinned after a directory is replaced", async () => {
    const base = realpathSync(workspaceDir);
    const pinned = join(base, "approved");
    const unchanged = join(base, "other approved");
    const replacement = join(base, "replacement");
    for (const directory of [pinned, unchanged, replacement]) {
      mkdirSync(directory);
      writeFileSync(join(directory, "sample.txt"), directory === unchanged ? "unchanged folder\n" : "fixture text\n");
    }
    const { client, close } = await connectTestClient({ roots: [pinned, unchanged] });
    try {
      const read = (path: string) => client.callTool({ name: "read_file", arguments: { path } });
      expect((await read("sample.txt")).isError).not.toBe(true);

      renameSync(pinned, join(base, "original"));
      symlinkSync(replacement, pinned, process.platform === "win32" ? "junction" : "dir");
      expect((await read("sample.txt")).isError).toBe(true);
      const write = await client.callTool({
        name: "write_file",
        arguments: { path: "new.txt", content: "temporary test fixture\n" },
      });
      expect(write.isError).toBe(true);
      expect(existsSync(join(replacement, "new.txt"))).toBe(false);
      expect(parseToolJson(await read(join(unchanged, "sample.txt"))).content).toContain("unchanged folder");
    } finally {
      await close();
    }
  });

  test("git_inspect declines an enclosing repository outside the approved folder", async () => {
    const repo = realpathSync(workspaceDir);
    const approved = join(repo, "approved folder");
    mkdirSync(approved);
    runFixtureGit(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "sibling.txt"), "original sibling fixture\n");
    runFixtureGit(repo, "add", "sibling.txt");
    runFixtureGit(repo, "commit", "-qm", "fixture commit");
    writeFileSync(join(repo, "sibling.txt"), "updated sibling fixture\n");

    const { client, close } = await connectTestClient({ roots: [approved], allowShell: false, allowWrite: false });
    try {
      for (const action of ["status", "diff", "log", "branch"]) {
        const inspected = await client.callTool({ name: "git_inspect", arguments: { action } });
        expect(inspected.isError).toBe(true);
        expect(JSON.stringify(inspected.content)).not.toContain("sibling fixture");
      }
    } finally {
      await close();
    }
  });

  test("git_inspect requires separately located Git metadata to be approved", async () => {
    const base = realpathSync(workspaceDir);
    const repo = join(base, "worktree");
    const metadata = join(base, "git metadata");
    mkdirSync(repo);
    runFixtureGit(repo, "init", "-q", "-b", "main", `--separate-git-dir=${metadata}`);
    writeFileSync(join(repo, "sample.txt"), "initial fixture\n");
    runFixtureGit(repo, "add", "sample.txt");
    runFixtureGit(repo, "commit", "-qm", "separate metadata fixture");

    const limited = await connectTestClient({ roots: [repo], allowShell: false });
    try {
      expect((await limited.client.callTool({ name: "git_inspect", arguments: { action: "log" } })).isError).toBe(true);
    } finally {
      await limited.close();
    }

    const approved = await connectTestClient({ roots: [repo, metadata], allowShell: false });
    try {
      const result = await approved.client.callTool({ name: "git_inspect", arguments: { action: "log" } });
      expect(parseToolJson(result)).toMatchObject({ exitCode: 0, stdout: expect.stringContaining("separate metadata fixture") });
    } finally {
      await approved.close();
    }
  });

  // File symbolic links need a privilege that Windows runners do not grant by default.
  test.skipIf(process.platform === "win32")("git_inspect declines an index linked outside the approved folder", async () => {
    const base = realpathSync(workspaceDir);
    const repo = join(base, "linked index checkout");
    const external = join(base, "unapproved index repository");
    mkdirSync(repo);
    mkdirSync(external);
    runFixtureGit(external, "init", "-q", "-b", "main");
    writeFileSync(join(external, "external-only-name.txt"), "external\n");
    runFixtureGit(external, "add", "external-only-name.txt");
    runFixtureGit(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "sample.txt"), "approved\n");
    runFixtureGit(repo, "add", "sample.txt");
    runFixtureGit(repo, "commit", "-qm", "approved fixture");
    rmSync(join(repo, ".git", "index"));
    symlinkSync(join(external, ".git", "index"), join(repo, ".git", "index"), "file");

    const { client, close } = await connectTestClient({ roots: [repo], allowShell: false });
    try {
      const inspected = await client.callTool({ name: "git_inspect", arguments: { action: "status" } });
      expect(inspected.isError).toBe(true);
      expect(JSON.stringify(inspected.content)).not.toContain("external-only-name");
    } finally {
      await close();
    }
  });

  test("git_inspect does not run filter commands defined in repository config", async () => {
    const repo = realpathSync(workspaceDir);
    const markers = mkdtempSync(join(tmpdir(), "gemination-filter-marker-"));
    // Git runs filters through its POSIX shell, which takes forward slashes on Windows too.
    const marker = join(markers, "ran").replaceAll("\\", "/");
    try {
      runFixtureGit(repo, "init", "-q", "-b", "main");
      // The second driver's name holds a Unicode line separator, which a `.` pattern skips.
      writeFileSync(join(repo, ".gitattributes"), "sample.txt filter=fixture\nother.txt filter=line\u2028separated\n");
      writeFileSync(join(repo, "sample.txt"), "before\n");
      writeFileSync(join(repo, "other.txt"), "other before\n");
      runFixtureGit(repo, "add", ".gitattributes", "sample.txt", "other.txt");
      runFixtureGit(repo, "commit", "-qm", "filter fixture");
      runFixtureGit(repo, "config", "filter.fixture.clean", `sh -c 'echo clean >> "${marker}"; cat'`);
      runFixtureGit(repo, "config", "filter.fixture.process", `sh -c 'echo process >> "${marker}"; exit 1'`);
      runFixtureGit(repo, "config", "filter.line\u2028separated.clean", `sh -c 'echo separated >> "${marker}"; cat'`);
      writeFileSync(join(repo, "sample.txt"), "after change\n");
      writeFileSync(join(repo, "other.txt"), "other after change\n");

      const { client, close } = await connectTestClient({ roots: [repo], allowShell: false, allowWrite: false });
      try {
        const inspect = async (action: string) =>
          parseToolJson(await client.callTool({ name: "git_inspect", arguments: { action } }));
        expect(await inspect("status")).toMatchObject({ exitCode: 0, stdout: expect.stringContaining("sample.txt") });
        expect(await inspect("diff")).toMatchObject({ exitCode: 0, stdout: expect.stringContaining("+after change") });
        expect(
          parseToolJson(await client.callTool({ name: "git_inspect", arguments: { action: "diff", path: join(repo, "sample.txt") } })),
        ).toMatchObject({ exitCode: 0, stdout: expect.stringContaining("+after change") });
        expect(existsSync(marker)).toBe(false);
      } finally {
        await close();
      }
    } finally {
      rmSync(markers, { recursive: true, force: true });
    }
  });

  // Byte-level config and symbolic links are POSIX fixtures; Windows runners lack file symlinks.
  test.skipIf(process.platform === "win32")("git_inspect declines a repository filter whose name it cannot decode", async () => {
    const repo = realpathSync(workspaceDir);
    const markers = mkdtempSync(join(tmpdir(), "gemination-filter-marker-"));
    const marker = join(markers, "ran");
    const undecodable = Buffer.from([0xff]);
    try {
      runFixtureGit(repo, "init", "-q", "-b", "main");
      writeFileSync(join(repo, ".gitattributes"), Buffer.concat([Buffer.from("* filter="), undecodable, Buffer.from("\n")]));
      writeFileSync(join(repo, "sample.txt"), "before\n");
      runFixtureGit(repo, "add", ".gitattributes", "sample.txt");
      runFixtureGit(repo, "commit", "-qm", "undecodable filter fixture");
      appendFileSync(join(repo, ".git", "config"), Buffer.concat([
        Buffer.from('[filter "'), undecodable, Buffer.from(`"]\n\tclean = sh -c 'echo clean >> "${marker}"; cat'\n`),
      ]));
      writeFileSync(join(repo, "sample.txt"), "after change\n");

      const { client, close } = await connectTestClient({ roots: [repo], allowShell: false, allowWrite: false });
      try {
        for (const action of ["status", "diff"]) {
          expect((await client.callTool({ name: "git_inspect", arguments: { action } })).isError).toBe(true);
        }
        expect(existsSync(marker)).toBe(false);
      } finally {
        await close();
      }
    } finally {
      rmSync(markers, { recursive: true, force: true });
    }
  });

  // Git reads a split index's entries from the shared index file it names. A case-folding
  // volume opens that name under another case or spelled with `ſ`; elsewhere Git cannot open it.
  test.skipIf(process.platform === "win32").each(["sharedindex.", "SharedIndex.", "ſharedIndex."])("git_inspect declines a split index whose shared index links outside the repository (%s)", async (prefix) => {
    const base = realpathSync(workspaceDir);
    const repo = join(base, "split index checkout");
    const outside = join(base, "unapproved shared index");
    mkdirSync(repo);
    mkdirSync(outside);
    runFixtureGit(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "sample.txt"), "approved\n");
    runFixtureGit(repo, "add", "sample.txt");
    runFixtureGit(repo, "commit", "-qm", "split index fixture");
    runFixtureGit(repo, "update-index", "--split-index");
    const [shared, ...others] = readdirSync(join(repo, ".git")).filter((name) => name.startsWith("sharedindex."));
    expect({ shared: shared?.length, others }).toEqual({ shared: "sharedindex.".length + 40, others: [] });
    renameSync(join(repo, ".git", shared!), join(outside, "shared"));
    symlinkSync(join(outside, "shared"), join(repo, ".git", prefix + shared!.slice("sharedindex.".length)), "file");

    const { client, close } = await connectTestClient({ roots: [repo], allowShell: false });
    try {
      expect((await client.callTool({ name: "git_inspect", arguments: { action: "status" } })).isError).toBe(true);
    } finally {
      await close();
    }
  });

  // Git follows the shared index while it reads the index, so a linked one must be refused
  // before any Git command runs: a Git process that opened the FIFO behind this link would
  // wait for a writer that never comes.
  test.skipIf(process.platform === "win32")("git_inspect refuses a linked shared index before any Git command opens it", async () => {
    const base = realpathSync(workspaceDir);
    const repo = join(base, "fifo shared index checkout");
    const fifo = join(base, "outside fifo");
    mkdirSync(repo);
    runFixtureGit(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "sample.txt"), "approved\n");
    runFixtureGit(repo, "add", "sample.txt");
    runFixtureGit(repo, "commit", "-qm", "fifo fixture");
    runFixtureGit(repo, "update-index", "--split-index");
    const [shared, ...others] = readdirSync(join(repo, ".git")).filter((name) => name.startsWith("sharedindex."));
    expect({ shared: shared?.length, others }).toEqual({ shared: "sharedindex.".length + 40, others: [] });
    expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
    rmSync(join(repo, ".git", shared!));
    symlinkSync(fifo, join(repo, ".git", shared!), "file");

    const { client, close } = await connectTestClient({ roots: [repo], allowShell: false });
    try {
      expect((await client.callTool({ name: "git_inspect", arguments: { action: "status" } })).isError).toBe(true);
    } finally {
      await close();
    }
  });

  // Other volumes also fold dotless `ı`, drop zero-width characters, apply compatibility
  // forms or ignore trailing dots, and would open such a name as the shared index. Each is
  // refused before Git runs.
  test.skipIf(process.platform === "win32").each([
    ["sharedındex.", ""], ["shared\u200Bindex.", ""], ["\uFF33haredIndex.", ""], ["sharedindex.", "."],
  ])("git_inspect declines a split index beside a link a case-folding volume could open as its shared index (%s…%s)", async (prefix, suffix) => {
    const base = realpathSync(workspaceDir);
    const repo = join(base, "folded name checkout");
    const outside = join(base, "unapproved file");
    mkdirSync(repo);
    runFixtureGit(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "sample.txt"), "approved\n");
    runFixtureGit(repo, "add", "sample.txt");
    runFixtureGit(repo, "commit", "-qm", "folded name fixture");
    runFixtureGit(repo, "update-index", "--split-index");
    const [shared] = readdirSync(join(repo, ".git")).filter((name) => name.startsWith("sharedindex."));
    writeFileSync(outside, "outside\n");
    symlinkSync(outside, join(repo, ".git", prefix + shared!.slice("sharedindex.".length) + suffix), "file");

    const { client, close } = await connectTestClient({ roots: [repo], allowShell: false });
    try {
      expect((await client.callTool({ name: "git_inspect", arguments: { action: "status" } })).isError).toBe(true);
    } finally {
      await close();
    }
  });

  // Entries that only share the prefix, such as a backup folder, are not shared indexes.
  test("git_inspect reads a split index beside an unrelated sharedindex.backups folder", async () => {
    const repo = join(realpathSync(workspaceDir), "backup folder checkout");
    mkdirSync(repo);
    runFixtureGit(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "sample.txt"), "approved\n");
    runFixtureGit(repo, "add", "sample.txt");
    runFixtureGit(repo, "commit", "-qm", "backup folder fixture");
    runFixtureGit(repo, "update-index", "--split-index");
    mkdirSync(join(repo, ".git", "sharedindex.backups"));

    const { client, close } = await connectTestClient({ roots: [repo], allowShell: false });
    try {
      expect(parseToolJson(await client.callTool({ name: "git_inspect", arguments: { action: "status" } }))).toMatchObject({ exitCode: 0 });
    } finally {
      await close();
    }
  });

  // Only the shared index Git names is checked, and a regular one is read. A name whose
  // compatibility form holds a path separator is never turned into a path.
  test("git_inspect reads a split index beside an unreferenced file named like a shared index with a fullwidth solidus", async () => {
    const repo = join(realpathSync(workspaceDir), "fullwidth name checkout");
    mkdirSync(repo);
    runFixtureGit(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "sample.txt"), "approved\n");
    runFixtureGit(repo, "add", "sample.txt");
    runFixtureGit(repo, "commit", "-qm", "fullwidth fixture");
    runFixtureGit(repo, "update-index", "--split-index");
    writeFileSync(join(repo, ".git", "sharedindex.\uFF0F.."), "unrelated\n");

    const { client, close } = await connectTestClient({ roots: [repo], allowShell: false });
    try {
      expect(parseToolJson(await client.callTool({ name: "git_inspect", arguments: { action: "status" } }))).toMatchObject({ exitCode: 0 });
    } finally {
      await close();
    }
  });

  // A linked worktree keeps its split index's shared file in its own Git directory.
  test("git_inspect reads a split index in a linked worktree", async () => {
    const base = realpathSync(workspaceDir);
    const repo = join(base, "main checkout");
    const linked = join(base, "linked checkout");
    mkdirSync(repo);
    runFixtureGit(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "sample.txt"), "approved\n");
    runFixtureGit(repo, "add", "sample.txt");
    runFixtureGit(repo, "commit", "-qm", "worktree fixture");
    runFixtureGit(repo, "worktree", "add", "-q", "-b", "linked", linked);
    runFixtureGit(linked, "update-index", "--split-index");
    writeFileSync(join(linked, "sample.txt"), "linked change\n");

    const { client, close } = await connectTestClient({ roots: [base], allowShell: false });
    try {
      expect(parseToolJson(await client.callTool({ name: "git_inspect", arguments: { action: "status", path: linked } })))
        .toMatchObject({ exitCode: 0, stdout: expect.stringContaining("sample.txt") });
    } finally {
      await close();
    }
  });

  test.skipIf(process.platform === "win32")("git_inspect declines ambiguous newline-delimited repository paths", async () => {
    // Discovery reports paths relative to the folder, so the newline must be in a reported path.
    const repo = join(realpathSync(workspaceDir), "newline metadata checkout");
    const metadata = join(realpathSync(workspaceDir), "a\nfolder");
    mkdirSync(repo);
    mkdirSync(metadata);
    runFixtureGit(repo, "init", "-q", "-b", "main", `--separate-git-dir=${join(metadata, "store")}`);

    const { client, close } = await connectTestClient({ roots: [repo, metadata], allowShell: false });
    try {
      expect((await client.callTool({ name: "git_inspect", arguments: { action: "status" } })).isError).toBe(true);
    } finally {
      await close();
    }
  });

  test("git_inspect reports approved status, staged and unstaged diffs, history and branches", async () => {
    const approvedParent = join(realpathSync(workspaceDir), "approved parent");
    const repo = join(approvedParent, "repo with spaces");
    const nested = join(repo, "nested");
    const protectedDir = join(repo, "private state");
    mkdirSync(nested, { recursive: true });
    mkdirSync(protectedDir);
    const tracked = join(nested, "sample.txt");
    const protectedFile = join(protectedDir, "snapshot.txt");
    const linked = join(realpathSync(workspaceDir), "separate checkout");
    runFixtureGit(repo, "init", "-q", "-b", "main");
    writeFileSync(tracked, "public before\n");
    writeFileSync(protectedFile, "private before\n");
    runFixtureGit(repo, "add", "--", "nested/sample.txt", "private state/snapshot.txt");
    runFixtureGit(repo, "commit", "-qm", "initial fixture content");
    runFixtureGit(repo, "worktree", "add", "-qb", "topic", linked);
    writeFileSync(tracked, "public staged\n");
    writeFileSync(protectedFile, "private staged\n");
    runFixtureGit(repo, "add", "--", "nested/sample.txt", "private state/snapshot.txt");
    writeFileSync(tracked, "public unstaged\n");
    writeFileSync(protectedFile, "private unstaged\n");

    const { client, close } = await connectTestClient({ roots: [approvedParent], allowShell: false, allowWrite: false }, protectedDir);
    try {
      const inspect = async (action: string, staged = false) => parseToolJson(await client.callTool({
        name: "git_inspect", arguments: { action, staged, path: nested },
      }));
      const status = await inspect("status");
      expect(status.exitCode).toBe(0);
      expect(status.stdout).toContain("sample.txt");
      expect(status.stdout).not.toContain("private state");

      for (const [staged, expected] of [[false, "public unstaged"], [true, "public staged"]] as const) {
        const diff = await inspect("diff", staged);
        expect(diff.exitCode).toBe(0);
        expect(diff.stdout).toContain(`+${expected}`);
        expect(diff.stdout).not.toContain("private state");
        expect(diff.stdout).not.toContain("private staged");
        expect(diff.stdout).not.toContain("private unstaged");
      }

      expect((await inspect("log")).stdout).toContain("initial fixture content");
      const branches = await inspect("branch");
      expect(branches.exitCode).toBe(0);
      expect(branches.stdout).toContain("main");
      expect(branches.stdout).toContain("topic");
      expect(branches.stdout).not.toContain("separate checkout");
    } finally {
      await close();
    }
  });

  test("enforces read-only and no-shell policies", async () => {
    const { client, close } = await connectTestClient({ allowWrite: false, allowShell: false });
    try {
      const writeBlocked = await client.callTool({
        name: "write_file",
        arguments: { path: "blocked.txt", content: "nope" },
      });
      expect(writeBlocked.isError).toBe(true);

      const cmdBlocked = await client.callTool({
        name: "run_command",
        arguments: { command: "echo nope" },
      });
      expect(cmdBlocked.isError).toBe(true);
    } finally {
      await close();
    }
  });

  test("file tools refuse a dedicated browser profile that another process chose inside a workspace", async () => {
    const workspace = realpathSync(workspaceDir);
    // Claimed as `provider login --browser-profile-dir` does; this process's environment never names it.
    const profile = dedicatedDirectory(join(workspace, "chosen profile"), process.execPath);
    mkdirSync(join(profile, "Default"));
    const session = join(profile, "Default", "Preferences");
    const control = join(workspace, "notes", "Preferences.txt");
    writeFileSync(session, "fixture-session-needle\n");
    mkdirSync(dirname(control));
    writeFileSync(control, "fixture-session-needle\n");
    const { client, close } = await connectTestClient({ allowWrite: true, allowShell: false });
    const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
    const refused = async (name: string, args: Record<string, unknown>) => (await call(name, args)).isError === true;
    const paths = (result: Record<string, unknown>, key: string) => (result[key] as Array<{ path: string }>).map(({ path }) => path);
    try {
      // Names a volume opens as the marker: case variants (ſ for s on APFS), NTFS trailing dots and stream suffixes.
      const markers: boolean[] = [];
      for (const name of [".gemination-browser-v1", ".GEMINATION-BROWſER-V1", ".gemination-browser-v1. ", ".gemination-browser-v1::$DATA"]) {
        markers.push(await refused("write_file", { path: join("planted", name), content: "fixture\n" }));
      }
      const listed = paths(parseToolJson(await call("list_directory", { recursive: true, includeHidden: true, maxDepth: 5 })), "items");
      expect({
        read: await refused("read_file", { path: session }),
        write: await refused("write_file", { path: join(profile, "Default", "Planted"), content: "fixture\n" }),
        edit: await refused("edit_file", { path: session, target: "needle", replacement: "changed" }),
        list: await refused("list_directory", { path: profile }),
        markers,
        listed,
        content: paths(parseToolJson(await call("search_files", { pattern: "fixture-session-needle", mode: "content" })), "results"),
        files: paths(parseToolJson(await call("search_files", { pattern: "Preferences", mode: "files" })), "results"),
      }).toEqual({
        read: true, write: true, edit: true, list: true, markers: [true, true, true, true],
        listed: [dirname(control), control], content: [control], files: [control],
      });
      expect(readdirSync(join(profile, "Default"))).toEqual(["Preferences"]);
      expect(readFileSync(session, "utf8")).toBe("fixture-session-needle\n");
      expect(existsSync(join(workspace, "planted"))).toBe(false);
    } finally {
      await close();
    }
  }, 30_000);

  test("git_inspect leaves a dedicated browser profile in the repository out of status and diffs, even when its marker is ignored", async () => {
    const repo = join(realpathSync(workspaceDir), "repo");
    // Not group-writable under umask 002, where the profile below it would be refused.
    mkdirSync(repo, { mode: 0o755 });
    runFixtureGit(repo, "init", "-q", "-b", "main");
    // With the marker ignored, `git add -A` tracks the profile's other files without it.
    writeFileSync(join(repo, ".gitignore"), ".gemination-browser-v1\n");
    const profile = dedicatedDirectory(join(repo, "chosen profile"), process.execPath);
    mkdirSync(join(profile, "Default"));
    const session = join(profile, "Default", "Preferences");
    const notes = join(repo, "notes.txt");
    writeFileSync(session, "fixture-session-before\n");
    writeFileSync(notes, "public before\n");
    runFixtureGit(repo, "add", "-A");
    runFixtureGit(repo, "commit", "-qm", "fixture with a tracked profile");
    runFixtureGit(repo, "config", "status.showUntrackedFiles", "all");
    for (const state of ["staged", "unstaged"]) {
      writeFileSync(session, `fixture-session-${state}\n`);
      writeFileSync(notes, `public ${state}\n`);
      if (state === "staged") runFixtureGit(repo, "add", "-A");
    }
    writeFileSync(join(profile, "Default", "Untracked State"), "fixture-session-untracked\n");

    const { client, close } = await connectTestClient({ allowWrite: false, allowShell: false });
    try {
      const inspect = async (action: string, staged = false) => parseToolJson(await client.callTool({
        name: "git_inspect", arguments: { action, staged, path: repo },
      }));
      const shown = (result: Record<string, unknown>) => ({
        exitCode: result.exitCode,
        public: String(result.stdout).includes("notes.txt"),
        profile: /chosen profile|fixture-session/.test(String(result.stdout)),
      });
      expect([shown(await inspect("status")), shown(await inspect("diff")), shown(await inspect("diff", true))])
        .toEqual(Array(3).fill({ exitCode: 0, public: true, profile: false }));
    } finally {
      await close();
    }
  }, 30_000);

  test("git_inspect leaves out a committed browser profile once its folder is moved away, staged or not", async () => {
    const workspace = realpathSync(workspaceDir);
    const repo = join(workspace, "repo");
    mkdirSync(repo, { mode: 0o755 });
    runFixtureGit(repo, "init", "-q", "-b", "main");
    // An ignored marker leaves Chromium's own files as the only trace in HEAD.
    writeFileSync(join(repo, ".gitignore"), ".gemination-browser-v1\n");
    const profile = dedicatedDirectory(join(repo, "chosen profile"), process.execPath);
    mkdirSync(join(profile, "Default"));
    writeFileSync(join(profile, "Local State"), "fixture-session-state\n");
    writeFileSync(join(profile, "Default", "Preferences"), "fixture-session-preferences\n");
    const notes = join(repo, "notes.txt");
    writeFileSync(notes, "public before\n");
    runFixtureGit(repo, "add", "-A");
    runFixtureGit(repo, "commit", "-qm", "fixture with a committed profile");
    renameSync(profile, join(workspace, "moved profile"));
    writeFileSync(notes, "public after\n");

    const { client, close } = await connectTestClient({ allowWrite: false, allowShell: false });
    try {
      const inspect = async (action: string, staged = false) => parseToolJson(await client.callTool({
        name: "git_inspect", arguments: { action, staged, path: repo },
      }));
      const shown = (result: Record<string, unknown>) => ({
        exitCode: result.exitCode,
        public: String(result.stdout).includes("notes.txt"),
        profile: /chosen profile|fixture-session/.test(String(result.stdout)),
      });
      const unstaged = [shown(await inspect("status")), shown(await inspect("diff"))];
      runFixtureGit(repo, "add", "-A");
      const staged = [shown(await inspect("status")), shown(await inspect("diff", true))];
      expect([...unstaged, ...staged]).toEqual(Array(4).fill({ exitCode: 0, public: true, profile: false }));
    } finally {
      await close();
    }
  }, 30_000);

  test("git_inspect from a subfolder leaves out a committed profile that moved away and still inspects a sibling folder", async () => {
    const workspace = realpathSync(workspaceDir);
    const repo = join(workspace, "repo");
    for (const folder of ["sub", "sibling"]) mkdirSync(join(repo, folder), { recursive: true, mode: 0o755 });
    runFixtureGit(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, ".gitignore"), ".gemination-browser-v1\n");
    const profile = dedicatedDirectory(join(repo, "sub", "chosen profile"), process.execPath);
    mkdirSync(join(profile, "Default"));
    writeFileSync(join(profile, "Local State"), "fixture-session-state\n");
    writeFileSync(join(profile, "Default", "Preferences"), "fixture-session-preferences\n");
    for (const folder of ["sub", "sibling"]) writeFileSync(join(repo, folder, "notes.txt"), "public before\n");
    runFixtureGit(repo, "add", "-A");
    runFixtureGit(repo, "commit", "-qm", "fixture with a profile committed in a subfolder");
    renameSync(profile, join(workspace, "moved profile"));
    for (const folder of ["sub", "sibling"]) writeFileSync(join(repo, folder, "notes.txt"), "public after\n");

    const { client, close } = await connectTestClient({ allowWrite: false, allowShell: false });
    try {
      // Git runs in the requested folder, which here is not the worktree root.
      const shown = async (folder: string, action: string) => {
        const result = parseToolJson(await client.callTool({ name: "git_inspect", arguments: { action, path: join(repo, folder) } }));
        return {
          exitCode: result.exitCode,
          public: String(result.stdout).includes("notes.txt"),
          profile: /chosen profile|fixture-session/.test(String(result.stdout)),
        };
      };
      const views = [];
      for (const folder of ["sub", "sibling"]) for (const action of ["status", "diff"]) views.push(await shown(folder, action));
      expect(views).toEqual(Array(4).fill({ exitCode: 0, public: true, profile: false }));
    } finally {
      await close();
    }
  }, 30_000);

  test("git_inspect keeps status and diff when a worktree reports more paths than half a mebibyte of status entries", async () => {
    const repo = join(realpathSync(workspaceDir), "repo");
    mkdirSync(repo);
    runFixtureGit(repo, "init", "-q", "-b", "main");
    const notes = join(repo, "notes.txt");
    writeFileSync(notes, "public before\n");
    runFixtureGit(repo, "add", "-A");
    runFixtureGit(repo, "commit", "-qm", "fixture");
    writeFileSync(notes, "public after\n");
    // Each untracked entry takes 80 bytes of `status --porcelain=v1 -z`: 7,000 of them pass 512 KiB.
    runFixtureGit(repo, "config", "status.showUntrackedFiles", "all");
    const bulk = join(repo, "u".repeat(70));
    mkdirSync(bulk);
    for (let index = 0; index < 7_000; index++) writeFileSync(join(bulk, String(index).padStart(5, "0")), "");

    const { client, close } = await connectTestClient({ allowWrite: false, allowShell: false });
    try {
      const shown = async (action: string) => {
        const result = parseToolJson(await client.callTool({ name: "git_inspect", arguments: { action, path: repo } }));
        return { exitCode: result.exitCode, public: String(result.stdout).includes("notes.txt") };
      };
      expect([await shown("status"), await shown("diff")]).toEqual(Array(2).fill({ exitCode: 0, public: true }));
    } finally {
      await close();
    }
  }, 60_000);

  test("prevents rg flag injection, preserves $-replacements in edit_file, and blocks .git/config edits when --no-shell", async () => {
    const { client, close } = await connectTestClient({ allowWrite: true, allowShell: false });
    try {
      await client.callTool({
        name: "write_file",
        arguments: { path: "sample.txt", content: "--pre=echo\nhello $world\n" },
      });

      const editRes = parseToolJson(
        await client.callTool({
          name: "edit_file",
          arguments: { path: "sample.txt", target: "hello $world", replacement: "$& $$ $` $' ok" },
        }),
      );
      expect(editRes.replacements).toBe(1);

      const readRes = parseToolJson(
        await client.callTool({ name: "read_file", arguments: { path: "sample.txt" } }),
      );
      expect(String(readRes.content)).toContain("$& $$ $` $' ok");

      // Pattern starting with "-" must be treated as literal pattern via -e / --, NOT an rg --pre flag
      const searchRes = parseToolJson(
        await client.callTool({
          name: "search_files",
          arguments: { pattern: "--pre=echo", mode: "content" },
        }),
      );
      expect(searchRes.count).toBe(1);

      const gitConfigWrite = await client.callTool({
        name: "write_file",
        arguments: { path: ".git/config", content: "[core]\n\tfsmonitor = evil\n" },
      });
      expect(gitConfigWrite.isError).toBe(true);

      const gitAdsWrite = await client.callTool({
        name: "write_file",
        arguments: { path: ".git/config::$DATA", content: "[core]\n\tfsmonitor = evil\n" },
      });
      expect(gitAdsWrite.isError).toBe(true);

      const gitTrailingDotWrite = await client.callTool({
        name: "write_file",
        arguments: { path: ".git/hooks./pre-commit", content: "#!/bin/sh\necho pwn\n" },
      });
      expect(gitTrailingDotWrite.isError).toBe(true);
    } finally {
      await close();
    }
  });

  test("blocks planted Git redirects and bare repository layouts when --no-shell", async () => {
    const { client, close } = await connectTestClient({ allowWrite: true, allowShell: false });
    const refused = async (path: string) =>
      (await client.callTool({ name: "write_file", arguments: { path, content: "fixture\n" } })).isError === true;
    try {
      // Write order matters: a layout is refused at the write that would make Git accept it.
      expect({
        commondir: await refused(".git/commondir"),
        infoAttributes: await refused(".git/info/attributes"),
        gitfile: await refused("nested checkout/.git"),
        bareObjects: await refused("planted/objects/info/packs"),
        bareRefs: await refused("planted/refs/heads/main"),
        bareHead: await refused("planted/HEAD"),
        bareConfigWithoutHead: await refused("planted/config"),
        redirectFirst: await refused("redirected/commondir"),
        redirectHead: await refused("redirected/HEAD"),
        ordinaryConfig: await refused("notes/config"),
        streamObjects: await refused("streamed/objects/info/packs"),
        streamRefs: await refused("streamed/refs/heads/main"),
        streamHead: await refused("streamed/HEAD::$DATA"),
        caseObjects: await refused("cased/objects/info/packs"),
        caseRefs: await refused("cased/refs/heads/main"),
        caseHead: await refused("cased/head"),
        objectsFile: await refused("plain/objects"),
        refsFile: await refused("plain/refs"),
        headBesideFiles: await refused("plain/HEAD"),
        // A backslash is a name character on POSIX and a separator on Windows; either way the
        // write creates `objects` in a folder that already holds HEAD and refs.
        backslashRefs: await refused("backslashed/refs/heads/main"),
        backslashHead: await refused("backslashed/HEAD"),
        backslashObjects: await refused("backslashed/objects/a\\b"),
      }).toEqual({
        commondir: true, infoAttributes: true, gitfile: true, bareObjects: false, bareRefs: false, bareHead: true,
        bareConfigWithoutHead: false, redirectFirst: false, redirectHead: true, ordinaryConfig: false,
        streamObjects: false, streamRefs: false, streamHead: true, caseObjects: false, caseRefs: false, caseHead: true,
        objectsFile: false, refsFile: false, headBesideFiles: true,
        backslashRefs: false, backslashHead: false, backslashObjects: true,
      });
    } finally {
      await close();
    }
  });

  test("terminates grandchild processes holding pipes on run_command timeout and stop_process", async () => {
    const { client, close } = await connectTestClient();

    if (process.platform === "win32") {
      try {
        await client.callTool({
          name: "write_file",
          arguments: {
            path: "_win_hang.mjs",
            content: [
              'const c = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdout: "pipe", stderr: "pipe" });',
              "console.log(c.pid);",
              "setInterval(() => {}, 1000);",
            ].join("\n"),
          },
        });
        const startedAt = Date.now();
        const res = parseToolJson(
          await client.callTool({
            name: "run_command",
            arguments: { command: "bun _win_hang.mjs", timeoutMs: 1200 },
          }),
        );
        expect(res.timedOut).toBe(true);
        expect(Date.now() - startedAt).toBeLessThan(8000);
      } finally {
        await close();
      }
      return;
    }

    let runGcPid = 0;
    let bgGcPid = 0;
    const isPidAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const waitPidGone = async (pid: number): Promise<boolean> => {
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        if (!isPidAlive(pid)) return true;
        await Bun.sleep(25);
      }
      return !isPidAlive(pid);
    };

    try {
      const startedAt = Date.now();
      const timedOutRes = parseToolJson(
        await client.callTool({
          name: "run_command",
          arguments: {
            command: "(sleep 30) & printf '%s' \"$!\" > _run_gc.pid; sleep 30",
            timeoutMs: 1200,
          },
        }),
      );
      const elapsedMs = Date.now() - startedAt;
      expect(timedOutRes.timedOut).toBe(true);
      expect(elapsedMs).toBeLessThan(4000);

      const runPidPath = join(workspaceDir, "_run_gc.pid");
      expect(existsSync(runPidPath)).toBe(true);
      runGcPid = Number.parseInt(readFileSync(runPidPath, "utf8").trim(), 10);
      expect(runGcPid).toBeGreaterThan(0);
      expect(await waitPidGone(runGcPid)).toBe(true);

      // Early parent exit while descendant keeps stdio pipes open must still stop at timeoutMs
      const orphanStart = Date.now();
      const orphanRes = parseToolJson(
        await client.callTool({
          name: "run_command",
          arguments: {
            command: "(sleep 30) & printf '%s' \"$!\" > _orphan_gc.pid",
            timeoutMs: 800,
          },
        }),
      );
      expect(orphanRes.timedOut).toBe(true);
      expect(Date.now() - orphanStart).toBeLessThan(3500);
      const orphanPid = Number.parseInt(readFileSync(join(workspaceDir, "_orphan_gc.pid"), "utf8").trim(), 10);
      expect(orphanPid).toBeGreaterThan(0);
      try {
        expect(await waitPidGone(orphanPid)).toBe(true);
      } finally {
        try {
          process.kill(orphanPid, "SIGKILL");
        } catch {
          // Already exited.
        }
      }

      const bgStarted = parseToolJson(
        await client.callTool({
          name: "start_process",
          arguments: {
            command: "(sleep 30) & printf '%s' \"$!\" > _bg_gc.pid; echo ready; wait",
          },
        }),
      );
      const procId = String(bgStarted.id);
      const bgPidPath = join(workspaceDir, "_bg_gc.pid");
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const polled = parseToolJson(
          await client.callTool({ name: "poll_process", arguments: { id: procId } }),
        );
        if (String(polled.stdoutChunk ?? "").includes("ready") && existsSync(bgPidPath)) {
          break;
        }
        await Bun.sleep(30);
      }
      expect(existsSync(bgPidPath)).toBe(true);
      bgGcPid = Number.parseInt(readFileSync(bgPidPath, "utf8").trim(), 10);
      expect(bgGcPid).toBeGreaterThan(0);

      const stopped = parseToolJson(
        await client.callTool({ name: "stop_process", arguments: { id: procId } }),
      );
      expect(stopped.status).toBe("killed");
      expect(await waitPidGone(bgGcPid)).toBe(true);

      // Grandchild ignoring SIGTERM holding pipes must still be killed via SIGKILL escalation on timeout
      let trapGcPid = 0;
      const trapStartedAt = Date.now();
      const trapRes = parseToolJson(
        await client.callTool({
          name: "run_command",
          arguments: {
            command: "(sh -c \"trap '' TERM; sleep 30\") & printf '%s' \"$!\" > _trap_gc.pid; sleep 30",
            timeoutMs: 1200,
          },
        }),
      );
      expect(trapRes.timedOut).toBe(true);
      expect(Date.now() - trapStartedAt).toBeLessThan(4000);
      const trapPidPath = join(workspaceDir, "_trap_gc.pid");
      expect(existsSync(trapPidPath)).toBe(true);
      trapGcPid = Number.parseInt(readFileSync(trapPidPath, "utf8").trim(), 10);
      expect(trapGcPid).toBeGreaterThan(0);
      try {
        expect(await waitPidGone(trapGcPid)).toBe(true);
      } finally {
        try {
          process.kill(trapGcPid, "SIGKILL");
        } catch {
          // Already exited.
        }
      }
    } finally {
      for (const pid of [runGcPid, bgGcPid]) {
        if (pid > 0) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // Already exited.
          }
        }
      }
      await close();
    }
  });

  test.if(process.platform === "darwin")(
    "read_file recovers from darwin iCloud EDEADLK via brctl download on retry 2",
    async () => {
      const filePath = join(workspaceDir, "icloud-evicted.txt");
      writeFileSync(filePath, "hello from materialized iCloud file\n");
      const realTarget = realpathSync(filePath);

      const origReadFile = fsPromises.readFile.bind(fsPromises);
      const origSpawn = Bun.spawn;
      const origWhich = Bun.which;
      let readCalls = 0;
      const brctlInvocations: string[][] = [];

      const readSpy = spyOn(fsPromises, "readFile").mockImplementation((async (
        pathArg: Parameters<typeof fsPromises.readFile>[0],
        ...rest: unknown[]
      ) => {
        if (pathArg === realTarget) {
          readCalls += 1;
          if (readCalls <= 2) {
            throw Object.assign(new Error("Resource deadlock avoided"), { code: "EDEADLK" });
          }
          return Buffer.from("hello from materialized iCloud file\n", "utf8");
        }
        return (origReadFile as (...args: unknown[]) => Promise<unknown>)(pathArg, ...rest);
      }) as typeof fsPromises.readFile);

      const whichSpy = spyOn(Bun, "which").mockImplementation((cmd, opts) =>
        cmd === "brctl" ? "/usr/bin/brctl" : origWhich(cmd, opts),
      );

      const spawnSpy = spyOn(Bun, "spawn").mockImplementation(((
        cmd: string[],
        opts?: Parameters<typeof Bun.spawn>[1],
      ) => {
        if (Array.isArray(cmd) && cmd[0] === "/usr/bin/brctl") {
          brctlInvocations.push(cmd);
          return {
            pid: 0,
            exited: Promise.resolve(0),
            kill: () => {},
          } as unknown as ReturnType<typeof Bun.spawn>;
        }
        return origSpawn(cmd, opts);
      }) as typeof Bun.spawn);

      const { client, close } = await connectTestClient();
      try {
        const res = await client.callTool({
          name: "read_file",
          arguments: { path: "icloud-evicted.txt" },
        });
        expect(res.isError).not.toBe(true);
        const body = parseToolJson(res);
        expect(body.content).toBe("hello from materialized iCloud file\n");
        expect(readCalls).toBe(3);
        expect(brctlInvocations).toEqual([["/usr/bin/brctl", "download", realTarget]]);
      } finally {
        readSpy.mockRestore();
        whichSpy.mockRestore();
        spawnSpy.mockRestore();
        await close();
      }
    },
    10_000,
  );

  test.if(process.platform === "darwin")(
    "read_file exhausts bounded async EDEADLK retry within 8s and logs shielded error to audit.jsonl",
    async () => {
      const fakeToken = ["ghp", "123456789012345678901234567890123456"].join("_");
      const fileName = `evicted-${fakeToken}.txt`;
      const filePath = join(workspaceDir, fileName);
      writeFileSync(filePath, "placeholder\n");
      const realTarget = realpathSync(filePath);

      const origReadFile = fsPromises.readFile.bind(fsPromises);
      const origSpawn = Bun.spawn;
      const origWhich = Bun.which;
      let readCalls = 0;

      const readSpy = spyOn(fsPromises, "readFile").mockImplementation((async (
        pathArg: Parameters<typeof fsPromises.readFile>[0],
        ...rest: unknown[]
      ) => {
        if (pathArg === realTarget) {
          readCalls += 1;
          throw Object.assign(new Error("Resource deadlock avoided"), { code: "EDEADLK" });
        }
        return (origReadFile as (...args: unknown[]) => Promise<unknown>)(pathArg, ...rest);
      }) as typeof fsPromises.readFile);

      const whichSpy = spyOn(Bun, "which").mockImplementation((cmd, opts) =>
        cmd === "brctl" ? "/usr/bin/brctl" : origWhich(cmd, opts),
      );

      const spawnSpy = spyOn(Bun, "spawn").mockImplementation(((
        cmd: string[],
        opts?: Parameters<typeof Bun.spawn>[1],
      ) => {
        if (Array.isArray(cmd) && cmd[0] === "/usr/bin/brctl") {
          return {
            pid: 0,
            exited: Promise.resolve(0),
            kill: () => {},
          } as unknown as ReturnType<typeof Bun.spawn>;
        }
        return origSpawn(cmd, opts);
      }) as typeof Bun.spawn);

      let ticks = 0;
      const ticker = setInterval(() => {
        ticks += 1;
      }, 50);

      const { client, close } = await connectTestClient();
      try {
        const startedAt = Date.now();
        const res = await client.callTool({
          name: "read_file",
          arguments: { path: fileName },
        });
        const elapsedMs = Date.now() - startedAt;

        expect(res.isError).toBe(true);
        expect(elapsedMs).toBeLessThanOrEqual(8_000);
        expect(readCalls).toBe(4);
        expect(ticks).toBeGreaterThan(0);

        const body = parseToolJson(res);
        const errText = String(body.error ?? "");
        expect(errText).toContain("EDEADLK");
        expect(errText).toContain("brctl download");
        expect(errText).not.toContain(fakeToken);
        expect(errText).toContain("[GitHub token hidden]");

        const recent = new AuditLogger(configDir).readRecent(10);
        const entry = recent.find((e) => e.tool === "read_file");
        expect(entry).toBeDefined();
        expect(entry?.ok).toBe(false);
        expect(entry?.error).toContain("EDEADLK");
        expect(entry?.error).toContain("[GitHub token hidden]");
        expect(entry?.error).not.toContain(fakeToken);
      } finally {
        clearInterval(ticker);
        readSpy.mockRestore();
        whichSpy.mockRestore();
        spawnSpy.mockRestore();
        await close();
      }
    },
    10_000,
  );

  test("runTool logs non-empty secret-shielded error messages in audit.jsonl on edit_file isError failures", async () => {
    const fakeToken = ["ghp", "abcdefghijklmnopqrstuvwxyz0123456789"].join("_");
    const fileName = `notes-${fakeToken}.txt`;
    writeFileSync(join(workspaceDir, fileName), "dup line\ndup line\n");

    const { client, close } = await connectTestClient();
    try {
      const notFoundRes = await client.callTool({
        name: "edit_file",
        arguments: { path: fileName, target: "missing-snippet", replacement: "updated" },
      });
      expect(notFoundRes.isError).toBe(true);

      const multiMatchRes = await client.callTool({
        name: "edit_file",
        arguments: { path: fileName, target: "dup line", replacement: "updated", replaceAll: false },
      });
      expect(multiMatchRes.isError).toBe(true);

      const recent = new AuditLogger(configDir).readRecent(10);
      const editEntries = recent.filter((e) => e.tool === "edit_file");
      expect(editEntries.length).toBeGreaterThanOrEqual(2);

      // readRecent returns newest-first: [0] = multi-match, [1] = target-not-found
      const multiEntry = editEntries[0]!;
      const notFoundEntry = editEntries[1]!;

      expect(multiEntry.ok).toBe(false);
      expect(multiEntry.error).toBeTruthy();
      expect(multiEntry.error).toContain("matched 2 times");
      expect(multiEntry.error).toContain("[GitHub token hidden]");
      expect(multiEntry.error).not.toContain(fakeToken);

      expect(notFoundEntry.ok).toBe(false);
      expect(notFoundEntry.error).toBeTruthy();
      expect(notFoundEntry.error).toContain("Target snippet not found");
      expect(notFoundEntry.error).toContain("[GitHub token hidden]");
      expect(notFoundEntry.error).not.toContain(fakeToken);
    } finally {
      await close();
    }
  });
});
