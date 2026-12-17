import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const fixture = fileURLToPath(new URL("./fixtures/omp-transport-fixture.js", import.meta.url));

// Make both OMP entry points resolvable before the isolated Bun process starts.
function installFixtureApi(root: string): void {
  const pkg = join(root, "node_modules", "@oh-my-pi", "pi-ai");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({
    name: "@oh-my-pi/pi-ai", type: "module", exports: {
      "./providers/register-builtins": "./builtins.js", "./utils/event-stream": "./events.js",
    },
  }));
  writeFileSync(join(pkg, "builtins.js"), "export const streamOpenAICompletions = globalThis.transportFixture.fixtureStream;\n");
  writeFileSync(join(pkg, "events.js"), "export const AssistantMessageEventStream = globalThis.transportFixture.EventStream;\n");
}

test.each([
  "stock", "stock-capabilities", "capability-error", "bad-contract", "missing-limit", "unset",
  "recover", "fresh", "concurrent", "caller-key", "model-key", "conflict",
  "validation", "auth", "busy", "cooldown", "quota", "unknown", "commit", "network", "cancel", "empty",
  "pool-recover", "pool-unknown", "pool-journal-busy",
])("generated OMP extension transport: %s", (scenario) => {
  const root = mkdtempSync(join(tmpdir(), "gemination-omp-transport-"));
  try {
    installFixtureApi(root);
    const result = Bun.spawnSync([process.execPath, "--no-env-file", "--no-install", fixture, scenario], {
      cwd: root,
      env: {
        HOME: root, USERPROFILE: root, PI_CODING_AGENT_DIR: root, PI_CONFIG_DIR: "fixture-config",
        GEMINATION_PROVIDER_API_KEY: "fixture-provider-key",
      },
      stdout: "pipe", stderr: "pipe", timeout: 20_000,
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(JSON.parse(result.stdout.toString())).toMatchObject({ scenario, ok: true });
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});
