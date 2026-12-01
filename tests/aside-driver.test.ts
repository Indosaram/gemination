import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Script } from "node:vm";
import { makeMockCli } from "./helpers/mock-cli.ts";

const email = "owner@example.org";
const pagePath = join(import.meta.dir, "../src/aside-page.js");
const pageScript = new Script("(async () => {\n" + readFileSync(pagePath, "utf8") + "\n})()");

const cases = [
  { scenario: "account absent", accounts: [], visible: [], fills: 0, tabs: 0, error: "account_unavailable" },
  { scenario: "ambiguous signed-in account", accounts: [email, email], visible: [], fills: 0, tabs: 0, error: "account_unavailable" },
  { scenario: "another account on first paint", accounts: [email], visible: ["other@example.org"], fills: 0, tabs: 1, error: "account_mismatch" },
  { scenario: "account switches after filling", accounts: [email], visible: [email, "other@example.org"], fills: 1, tabs: 1, error: "account_mismatch" },
  { scenario: "account switches while generating", accounts: [email], visible: [email, email, "other@example.org"], fills: 1, submissions: 1, tabs: 1, error: "account_mismatch" },
];

test.each(cases)("fails closed when $scenario", async ({ accounts, visible, fills, submissions = 0, tabs, error }) => {
  let opened = 0;
  let closed = 0;
  let checks = 0;
  let fillsObserved = 0;
  let sends = 0;
  const browserState = {
    URL,
    request: { email, prompt: "fixture" },
    googleAccounts: { list: () => accounts.map((addr, i) => ({ email: addr, accountId: i + 1 })) },
    snapshot: () => ({ tree: "", diff: "" }),
    openTab: (url: string) => {
      opened++;
      return {
        url: () => url,
        locator: () => ({ waitFor: () => {}, count: () => 0, getAttribute: () => "Google Account: Example (" + visible[checks++] + ")" }),
        getByRole: () => ({ waitFor: () => {}, fill: () => { fillsObserved++; }, press: () => { sends++; } }),
      };
    },
    closeTab: () => { closed++; },
  };

  await expect(pageScript.runInNewContext(browserState)).rejects.toThrow(error);
  expect({ opened, closed, fillsObserved, sends }).toEqual({ opened: tabs, closed: tabs, fillsObserved: fills, sends: submissions });
});

test("writes only the verified return frame and sends quoted prompt data over stdin", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gemination-aside-test-"));
  const prompt = 'Here are quotes, Unicode and a newline: "안녕"\n$HOME';
  try {
    const aside = makeMockCli(dir, "aside", [
      'const src = await Bun.stdin.text();',
      'const line = src.split("\\n", 1)[0];',
      'const data = JSON.parse(line.slice("const request = ".length, -1));',
      'if (process.argv.includes(data.prompt) || process.env.GEMINATION_PROVIDER_ADMIN_TOKEN || process.env.API_KEY) process.exit(14);',
      'const text = "driver-log\\nGEMINATION_REPLY/1 " + JSON.stringify({text: data.email + "\\n" + data.prompt}) + "\\ncleanup";',
      'console.log(JSON.stringify({run:{content:[{type:"text",text}],error:null}}));',
    ].join("\n"));
    const p = Bun.spawn([process.execPath, join(import.meta.dir, "../src/aside-driver.ts")], {
      stdin: new Blob([JSON.stringify({ prompt })]), stdout: "pipe", stderr: "pipe",
      env: { ...process.env, GEMINATION_ASIDE_BIN: aside, GEMINATION_ASIDE_PROFILE: "profile-a", GEMINATION_GOOGLE_ACCOUNT: email, GEMINATION_PROVIDER_ADMIN_TOKEN: "private-fixture", API_KEY: "private-fixture" },
    });
    const [raw, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
    expect(code).toBe(0);
    expect(JSON.parse(raw)).toEqual({ text: email + "\n" + prompt });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
