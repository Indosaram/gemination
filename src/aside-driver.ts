import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { z } from "zod";
import { version } from "../package.json";
import { asideBinding, browserEnvironment } from "./aside-environment.ts";
import { driverMain, failureFrom, pageFailure, type BrowserSession } from "./page-driver.ts";

const replResult = z.object({
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
  isError: z.boolean().optional(),
});

// Even when a local Aside daemon reuses a REPL, each client owns its own
// page program and protocol output. Wrap the cell verbatim, including the
// driver's serialized input. Never search/replace strings in the prompt.
export class AsideTurn {
  private readonly key = "gemination_" + crypto.randomUUID();
  private readonly prefix = this.key + " ";
  cell(code: string) {
    return `await (async (globalThis, emit) => {
      globalThis.emit = emit;
      const console = { log: line => globalThis.emit(${JSON.stringify(this.prefix)} + line) };
      const gemination = globalThis.gemination;
      ${code}
    })(globalThis[${JSON.stringify(this.key)}] ??= {}, line => console.log(line));`;
  }
  read(lines: string[]) {
    return lines.filter(line => line.startsWith(this.prefix)).map(line => line.slice(this.prefix.length));
  }
  dispose() { return `delete globalThis[${JSON.stringify(this.key)}];`; }
}

function asideSession(): BrowserSession {
  const target = asideBinding.parse(process.env);
  const transport = new StdioClientTransport({
    command: target.GEMINATION_ASIDE_BIN,
    args: ["mcp", "--host", "local", "--profile", target.GEMINATION_ASIDE_PROFILE],
    env: browserEnvironment(), stderr: "ignore",
  });
  const client = new Client({ name: "gemination", version });
  const turn = process.env.GEMINATION_DRIVER_CONTROL === "parallel-v1" ? new AsideTurn() : undefined;
  const call = (code: string, options: { signal: AbortSignal; timeout: number }) => client.callTool({
    name: "repl", arguments: { title: "Gemination", code, profile_id: target.GEMINATION_ASIDE_PROFILE },
  }, undefined, options);
  return {
    email: target.GEMINATION_GOOGLE_ACCOUNT, modeId: target.GEMINATION_ASIDE_MODE_ID,
    connect: options => client.connect(transport, options),
    async repl(code, options) {
      const result = replResult.parse(await call(turn ? turn.cell(code) : code, options));
      if (result.isError) {
        // Aside's text starts with the error the call threw.
        const text = result.content[0]?.text ?? "";
        throw pageFailure(text.match(/^Error: Error: ([a-z_]+)(?:\n|$)/)?.[1], failureFrom("repl", text.split("\n", 1)[0]));
      }
      const lines = result.content.filter(item => item.type === "text").flatMap(item => item.text?.split("\n") ?? []);
      return turn ? turn.read(lines) : lines;
    },
    async close() {
      if (turn) await call(turn.dispose(), { signal: AbortSignal.timeout(500), timeout: 500 }).catch(() => {});
      await client.close();
    },
  };
}

if (import.meta.main) await driverMain(asideSession);
