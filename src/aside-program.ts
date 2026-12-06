import { readFileSync } from "node:fs";
import { join } from "node:path";

// Aside's REPL does not load modules. These scripts run in a single local
// request scope; only the ordinary page path ever sends functions to a tab.
const scripts = ["aside-snapshot.js", "aside-snapshot-reply.js", "aside-snapshot-turn.js", "aside-snapshot-picker.js", "aside-page.js"];

export function readAsideProgram(directory = import.meta.dir): string {
  return scripts.map(name => readFileSync(join(directory, name), "utf8")).join("\n");
}
