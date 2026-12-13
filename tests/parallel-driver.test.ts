import { expect, test } from "bun:test";
import { createContext, Script } from "node:vm";
import { join } from "node:path";
import { AsideTurn } from "../src/aside-driver.ts";
import { readAsideProgram } from "../src/aside-program.ts";

test("Aside turns in one REPL keep page bindings, console frames and disposal separate", async () => {
  const lines: string[] = [];
  const shared = createContext({ console: { log: (line: string) => lines.push(line) }, URL, setTimeout, clearTimeout });
  const first = new AsideTurn(), second = new AsideTurn();
  const call = (cell: string) => new Script("(async () => {\n" + cell + "\n})()").runInContext(shared);
  const start = (turn: AsideTurn, prompt: string) => call(turn.cell(
    "const request = " + JSON.stringify({ dedicatedProfile: true, driverDeadline: Date.now() + 50_000, prompt }) + ";\n" +
    readAsideProgram() + "\nglobalThis.gemination.test = () => console.log(request.prompt);\n",
  ));
  const prompt = 'globalThis.gemination = { "hello": "gemination.finish()" }';
  await Promise.all([start(first, prompt), start(second, "second")]);
  await Promise.all([call(second.cell("gemination.test();")), call(first.cell("gemination.test();"))]);
  expect(first.read(lines)).toEqual([prompt]);
  expect(second.read(lines)).toEqual(["second"]);
  expect(shared.gemination).toBeUndefined();
  await call(first.dispose());
  await call(second.cell("gemination.test();"));
  expect(second.read(lines)).toEqual(["second", "second"]);
  await call(second.dispose());
  expect(Object.keys(shared).filter(key => key.startsWith("gemination_"))).toEqual([]);
});

const fakeDriver = String.raw`
  import { driverMain } from "./src/page-driver.ts";
  await driverMain(() => {
    let prompt;
    return {
      email: "fixture@example.test",
      async connect() {},
      async repl(code, { signal }) {
        if (code.startsWith("const request = ")) {
          const request = JSON.parse(code.split("\n", 1)[0].slice("const request = ".length, -1));
          if (request.allowResend || !request.parallel) throw new Error("unexpected options");
          prompt = request.prompt;
        }
        if (code === "await gemination.finish();") {
          if (prompt === "wait" || prompt === "refusal") {
            signal.throwIfAborted();
            await new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("private test detail"))));
          }
          if (prompt === "resend") return ["GEMINATION_RESEND/1"];
          return ["GEMINATION_REPLY/1 " + JSON.stringify({ text: prompt })];
        }
        if (code.includes("globalThis.gemination?.cancel()")) return prompt === "refusal" ? ["GEMINATION_COOLDOWN/1"] : [];
        return ["GEMINATION_SUBMIT/1 1"];
      },
      async close() {},
    };
  });
`;

test("parallel-v1 routes JSON lines, enforces the cap, declines a resend and cleans up on cancel and EOF", async () => {
  const child = Bun.spawn([process.execPath, "--no-env-file", "-e", fakeDriver], {
    cwd: join(import.meta.dir, ".."), stdin: "pipe", stdout: "pipe", stderr: "pipe",
    env: { ...process.env, GEMINATION_DRIVER_CONTROL: "parallel-v1" },
  });
  const timer = setTimeout(() => child.kill(), 10_000);
  const decoder = new TextDecoder();
  const reader = child.stdout.getReader();
  let buffer = "";
  async function frame() {
    while (!buffer.includes("\n")) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error("child exited before expected frame");
      buffer += decoder.decode(chunk.value, { stream: true });
    }
    const end = buffer.indexOf("\n");
    const result = JSON.parse(buffer.slice(0, end));
    buffer = buffer.slice(end + 1);
    return result;
  }
  async function send(id: number, prompt?: string) {
    const request = { prompt, allowResend: true, minSendIntervalMs: 0, cooldownPath: "unused" };
    child.stdin.write(JSON.stringify(prompt ? { id, request } : { id, cancel: true }) + "\n");
    await child.stdin.flush();
  }
  try {
    await send(1, "wait");
    expect(await frame()).toEqual({ id: 1, sent: true });
    await send(2, "fast 🙂");
    expect(await frame()).toEqual({ id: 2, sent: true });
    expect(await frame()).toMatchObject({ id: 2, reply: { text: "fast 🙂", sends: 1 } });
    await send(2); // A late cancellation must not reach any live request.
    await send(3, "resend");
    expect(await frame()).toEqual({ id: 3, sent: true });
    expect(await frame()).toEqual({ id: 3, exit: 66 });
    await send(4, "refusal");
    expect(await frame()).toEqual({ id: 4, sent: true });
    await send(5, "refusal");
    expect(await frame()).toEqual({ id: 5, sent: true });
    await send(6, "over-cap");
    expect(await frame()).toEqual({ id: 6, exit: 1 });
    await send(1);
    expect(await frame()).toEqual({ id: 1, exit: 1 });
    await send(4);
    expect(await frame()).toEqual({ id: 4, exit: 75 });
    await send(7, "blocked");
    expect(await frame()).toEqual({ id: 7, exit: 76 });
    await child.stdin.end();
    expect(await frame()).toEqual({ id: 5, exit: 75 });
    expect(await child.exited).toBe(0);
    expect(await new Response(child.stderr).text()).toBe("");
  } finally {
    clearTimeout(timer);
    child.kill();
  }
}, 15_000);
