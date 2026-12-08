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

function asideSession(): BrowserSession {
  const target = asideBinding.parse(process.env);
  const transport = new StdioClientTransport({
    command: target.GEMINATION_ASIDE_BIN,
    args: ["mcp", "--host", "local", "--profile", target.GEMINATION_ASIDE_PROFILE],
    env: browserEnvironment(), stderr: "ignore",
  });
  const client = new Client({ name: "gemination", version });
  return {
    email: target.GEMINATION_GOOGLE_ACCOUNT, modeId: target.GEMINATION_ASIDE_MODE_ID,
    connect: options => client.connect(transport, options),
    async repl(code, options) {
      const result = replResult.parse(await client.callTool({
        name: "repl", arguments: { title: "Gemination", code, profile_id: target.GEMINATION_ASIDE_PROFILE },
      }, undefined, options));
      if (result.isError) {
        // Aside's text starts with the error the call threw.
        const text = result.content[0]?.text ?? "";
        throw pageFailure(text.match(/^Error: Error: ([a-z_]+)(?:\n|$)/)?.[1], failureFrom("repl", text.split("\n", 1)[0]));
      }
      return result.content.filter(item => item.type === "text").flatMap(item => item.text?.split("\n") ?? []);
    },
    close: () => client.close(),
  };
}

if (import.meta.main) await driverMain(asideSession);
