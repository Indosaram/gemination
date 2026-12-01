import { join } from "node:path";
import { z } from "zod";
import { asideBinding, browserEnvironment } from "./aside-environment.ts";

const requestSchema = z.object({ prompt: z.string().min(1) });
const replySchema = z.object({ text: z.string().min(1) });
const asideResult = z.object({ run: z.object({
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
  error: z.string().nullable(),
}) });
const replyPrefix = "GEMINATION_REPLY/1 ";
const maxOutputBytes = 2 * 1024 * 1024;

class BrowserDriverError extends Error {}

async function readResult(stream: ReadableStream<Uint8Array>): Promise<string> {
  let bytes = 0;
  const chunks: string[] = [];
  const decoder = new TextDecoder();
  for await (const chunk of stream) {
    bytes += chunk.byteLength;
    if (bytes > maxOutputBytes) throw new BrowserDriverError("browser_result_too_large");
    chunks.push(decoder.decode(chunk, { stream: true }));
  }
  chunks.push(decoder.decode());
  return chunks.join("");
}

async function runDriver(): Promise<void> {
  const target = asideBinding.parse(process.env);
  const { prompt } = requestSchema.parse(await Bun.stdin.json());
  const input = JSON.stringify({ email: target.GEMINATION_GOOGLE_ACCOUNT, prompt });
  const pageProgram = await Bun.file(join(import.meta.dir, "aside-page.js")).text();
  // The command arguments never contain the model prompt. Only data serialized
  // by JSON.stringify is inserted in the REPL program's input declaration.
  const source = "const request = " + input + ";\n" + pageProgram;
  const child = Bun.spawn([target.GEMINATION_ASIDE_BIN, "repl", "--host", "local", "--profile", target.GEMINATION_ASIDE_PROFILE, "--json", "--file", "-"], {
    env: browserEnvironment(), stdin: new Blob([source]), stdout: "pipe", stderr: "ignore",
  });
  let forceStop: NodeJS.Timeout | undefined;
  function stopChild(): void {
    if (child.exitCode !== null || child.signalCode !== null || forceStop) return;
    child.kill("SIGTERM");
    forceStop = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }, 1300);
  }
  const deadline = setTimeout(stopChild, 115_000);
  process.on("SIGINT", stopChild);
  process.on("SIGTERM", stopChild);
  try {
    const [output, code] = await Promise.all([readResult(child.stdout), child.exited]);
    const result = asideResult.parse(JSON.parse(output));
    if (code !== 0 || result.run.error !== null) {
      const reason = result.run.error?.match(/^Error: (account_unavailable|account_mismatch|ambiguous_response|expected_new_chat|empty_response)(?:\n|$)/)?.[1];
      throw new BrowserDriverError(reason ?? "browser_session_failed");
    }
    const replies = result.run.content.filter(item => item.type === "text")
      .flatMap(item => item.text?.split("\n") ?? []).filter(line => line.startsWith(replyPrefix));
    if (replies.length !== 1) throw new BrowserDriverError("missing_verified_browser_reply");
    const reply = replySchema.parse(JSON.parse(replies[0].slice(replyPrefix.length)));
    process.stdout.write(JSON.stringify(reply));
  } finally {
    clearTimeout(deadline);
    stopChild();
    await child.exited;
    clearTimeout(forceStop);
    process.off("SIGINT", stopChild);
    process.off("SIGTERM", stopChild);
  }
}

if (import.meta.main) {
  try {
    await runDriver();
  } catch (error) {
    console.error(error instanceof BrowserDriverError ? error.message : "browser_driver_failed");
    process.exitCode = 1;
  }
}
