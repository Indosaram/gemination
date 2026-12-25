import { readFileSync } from "node:fs";
import { join } from "node:path";
import { accountReaderSource, headerAccount, accountIdentity, sidebarAccount } from "./gemini-account.ts";

// Aside's REPL does not load modules. These scripts run in a single local
// request scope; only the ordinary page path ever sends functions to a tab.
const scripts = ["aside-snapshot.js", "aside-snapshot-reply.js", "aside-snapshot-turn.js", "aside-snapshot-picker.js", "aside-page.js"];

export function readAsideProgram(directory = import.meta.dir): string {
  const program = scripts.map(name => readFileSync(join(directory, name), "utf8")).join("\n");
  const selectors = `const sidebarAccount = ${JSON.stringify(sidebarAccount)}, headerAccount = ${JSON.stringify(headerAccount)}, accountIdentity = ${accountIdentity};`;
  return selectors + "\n" + program.replaceAll("readDocumentAccount(", () => `(${accountReaderSource})(`);
}
