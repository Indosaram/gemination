import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { z } from "zod";
import { version } from "../package.json";
import { asideBinding, browserEnvironment } from "./aside-environment.ts";

// A Gemini web mode as the account's model picker lists it. A request may name
// one of its thinking levels; a reply lists the levels of the mode it checked.
const webMode = { id: z.string().regex(/^[a-f0-9]{16}$/), label: z.string().min(1) };
const requestSchema = z.object({
  prompt: z.string().min(1),
  allowResend: z.boolean(),
  minSendIntervalMs: z.number().int().nonnegative(),
  cooldownPath: z.string().min(1),
  webModel: z.object({ ...webMode, thinking: z.string().min(1).optional() }).strict().optional(),
  listModels: z.boolean().optional(),
});
const replySchema = z.object({
  text: z.string().min(1),
  models: z.array(z.object({ ...webMode, thinking: z.array(z.string().min(1)).optional() }).strict()).min(1).optional(),
});
const replResult = z.object({
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
  isError: z.boolean().optional(),
});
const replyPrefix = "GEMINATION_REPLY/1 ";
const resendFrame = "GEMINATION_RESEND/1";
const continueFrame = "GEMINATION_CONTINUE/1";
const submitPrefix = "GEMINATION_SUBMIT/1 ";
const submitStatus = new RegExp("^" + submitPrefix + "([0-2])(?: ([a-z_]+))?$");
const pageReason = /^(?:account_unavailable|account_mismatch|ambiguous_response|expected_new_chat|empty_response|browser_timeout|google_sorry|google_sorry_cooldown|web_model_mismatch)$/;
// Errors thrown outside submit arrive as Aside error results.
const pageError = /^Error: Error: ([a-z_]+)(?:\n|$)/;

// Return the tab count with terminal submit errors, too. Aside may return
// only the exception when a REPL call throws.
const submitCode = (step: string) => `{
  let failure;
  try {
    if (!await ${step}) console.log(${JSON.stringify(continueFrame)});
  } catch (error) {
    failure = ${pageReason}.test(error?.message) ? error.message : "browser_session_failed";
  }
  console.log(${JSON.stringify(submitPrefix)} + gemination.navigations + (failure ? " " + failure : ""));
}`;

// The whole browser session must finish within this time. Aside stops each REPL call at 120 s.
const driverTimeout = 115_000;
// Exit status for a reply that did not finish in time; the gateway answers 504.
const timeoutExit = 124;
// Exit status when Google showed its unusual-traffic page; the gateway stops the account for a cooldown.
const sorryExit = 75;
// Exit status when another gateway's shared cooldown blocks a send.
const networkCooldownExit = 76;
// Exit status when the page could not check the requested web model and sent nothing.
const modelMismatchExit = 65;
const exitCodes: Record<string, number> = {
  browser_timeout: timeoutExit, google_sorry: sorryExit, google_sorry_cooldown: networkCooldownExit, web_model_mismatch: modelMismatchExit,
};

class BrowserDriverError extends Error {
  constructor(message: string, readonly exitCode = 1) {
    super(message);
  }
}

function pageFailure(reason = ""): BrowserDriverError {
  const code = pageReason.test(reason) ? reason : "browser_session_failed";
  return new BrowserDriverError(code, exitCodes[code] ?? 1);
}

// Go owns the record and the HTTP retry deadline. Another gateway can write
// the record while the browser prepares a chat.
// Go writes RFC3339Nano with seconds, including when the fraction is absent.
const cooldownRecord = z.object({ until: z.iso.datetime({ offset: true }).regex(/T\d{2}:\d{2}:/) });

async function sharedCooldownActive(path: string): Promise<boolean> {
  try {
    const { until } = cooldownRecord.parse(JSON.parse(await readFile(path, "utf8")));
    const expiry = Date.parse(until);
    return !Number.isFinite(expiry) || expiry > Date.now();
  } catch (error) {
    // An absent record permits a send. An unreadable record stops it.
    return !(error instanceof Error && "code" in error && error.code === "ENOENT");
  }
}

async function runDriver(): Promise<void> {
  const target = asideBinding.parse(process.env);
  const { prompt, allowResend, minSendIntervalMs, cooldownPath, webModel, listModels } = requestSchema.parse(await Bun.stdin.json());
  const pageProgram = await Bun.file(join(import.meta.dir, "aside-page.js")).text();

  const stop = new AbortController();
  let timedOut = false;
  const driverDeadline = Date.now() + driverTimeout;
  const deadline = setTimeout(() => {
    timedOut = true;
    stop.abort();
  }, driverTimeout);
  const cancel = () => stop.abort();
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  // The command arguments never contain the model prompt. It reaches Aside in
  // the JSON-RPC request on its stdin.
  const transport = new StdioClientTransport({
    command: target.GEMINATION_ASIDE_BIN,
    args: ["mcp", "--host", "local", "--profile", target.GEMINATION_ASIDE_PROFILE],
    env: browserEnvironment(),
    stderr: "ignore",
  });
  const client = new Client({ name: "gemination", version });
  const options = { signal: stop.signal, timeout: driverTimeout };

  async function repl(code: string): Promise<string[]> {
    const result = replResult.parse(await client.callTool({
      name: "repl",
      arguments: { title: "Gemination", code, profile_id: target.GEMINATION_ASIDE_PROFILE },
    }, undefined, options));
    if (result.isError) {
      const reason = result.content[0]?.text?.match(pageError)?.[1];
      throw pageFailure(reason);
    }
    return result.content.filter(item => item.type === "text").flatMap(item => item.text?.split("\n") ?? []);
  }
  let navigations = 0;
  async function submitStep(step: string, program = ""): Promise<boolean> {
    const lines = await repl(program + submitCode(step));
    const status = lines.find(line => line.startsWith(submitPrefix))?.match(submitStatus);
    if (!status) throw new BrowserDriverError("missing_verified_browser_submit");
    navigations = Number(status[1]);
    if (status[2]) throw pageFailure(status[2]);
    return !lines.includes(continueFrame);
  }

  async function send(program = ""): Promise<boolean> {
    if (!(await submitStep("gemination.prepare()", program))) return false;
    const cooldown = await sharedCooldownActive(cooldownPath);
    return submitStep(`gemination.submit(${cooldown})`);
  }

  try {
    await client.connect(transport, options);
    const input = JSON.stringify({ email: target.GEMINATION_GOOGLE_ACCOUNT, prompt, allowResend, minSendIntervalMs, webModel, listModels, driverDeadline });
    // Only data serialized by JSON.stringify is inserted in the program's input declaration.
    if (!(await send("const request = " + input + ";\n" + pageProgram + "\n"))) {
      throw new BrowserDriverError("missing_verified_browser_submit");
    }
    // Record a conservative send time only after the page confirms Enter.
    let lastSend = performance.now();
    let lines = await repl("await gemination.finish();");
    let sends = 1;
    // The page asks for one resend in a new chat when Gemini kept no trace of the first send.
    if (lines.includes(resendFrame)) {
      if (await sharedCooldownActive(cooldownPath)) {
        lines = await repl("await gemination.finish(true);");
      } else {
        if (await send()) {
          lastSend = performance.now();
          sends++;
        }
        lines = await repl("await gemination.finish();");
      }
    }
    const replies = lines.filter(line => line.startsWith(replyPrefix));
    if (replies.length !== 1) throw new BrowserDriverError("missing_verified_browser_reply");
    const reply = replySchema.parse(JSON.parse(replies[0].slice(replyPrefix.length)));
    const lastSendAgeMs = Math.floor(performance.now() - lastSend);
    process.stdout.write(JSON.stringify({ text: reply.text, sends, lastSendAgeMs, models: reply.models }));
  } catch (error) {
    if (timedOut) throw new BrowserDriverError("browser_timeout", timeoutExit);
    throw error;
  } finally {
    clearTimeout(deadline);
    console.error("navigations=" + navigations);
    // Ending aside mcp closes the tabs its session opened.
    await client.close();
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
}

if (import.meta.main) {
  try {
    await runDriver();
  } catch (error) {
    console.error(error instanceof BrowserDriverError ? error.message : "browser_driver_failed");
    process.exitCode = error instanceof BrowserDriverError ? error.exitCode : 1;
  }
}
