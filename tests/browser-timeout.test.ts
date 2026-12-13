import { expect, test } from "bun:test";
import { join } from "node:path";

// Exercise the same JSON parser, timer setup and page program input as the
// gateway child, with a fixed clock and no browser or external calls.
const fixture = String.raw`
  import { driverMain } from "./src/page-driver.ts";
  Date.now = () => 1_000_000;
  const times = [];
  await driverMain(() => ({
    email: "test@example.invalid",
    dedicatedProfile: process.env.DEDICATED === "1" ? true : undefined,
    async connect({ timeout }) { times.push(timeout); },
    async repl(code, { timeout }) {
      if (code.startsWith("const request = ")) {
        const request = JSON.parse(code.split("\n", 1)[0].slice("const request = ".length, -1));
        times.push(request.driverDeadline - Date.now());
      }
      if (code === "await gemination.finish();") {
        times.push(timeout);
        return ["GEMINATION_REPLY/1 " + JSON.stringify({ text: times.join(",") })];
      }
      return ["GEMINATION_SUBMIT/1 1"];
    },
    async close() {},
  }));
`;

test.each([
  { dedicated: true, browserTimeoutMs: undefined, expected: 115_000 },
  { dedicated: true, browserTimeoutMs: 300_000, expected: 295_000 },
  { dedicated: false, browserTimeoutMs: 300_000, expected: 115_000 },
  { dedicated: false, browserTimeoutMs: 30_000, expected: 25_000 },
])("driver deadline for dedicated=$dedicated with budget $browserTimeoutMs", ({ dedicated, browserTimeoutMs, expected }) => {
  const request = { prompt: "fixture", minSendIntervalMs: 0, allowResend: false, cooldownPath: "unused", browserTimeoutMs };
  const result = Bun.spawnSync([process.execPath, "--no-env-file", "-e", fixture], {
    cwd: join(import.meta.dir, ".."), env: { ...process.env, GEMINATION_DRIVER_CONTROL: "", DEDICATED: dedicated ? "1" : "0" },
    stdin: Buffer.from(JSON.stringify(request)), stdout: "pipe", stderr: "pipe", timeout: 4_000,
  });
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout.toString()).text).toBe([expected, expected, expected].join(","));
});
