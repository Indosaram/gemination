import { runCli } from "./src/cli.ts";

// A direct Bun entry keeps provider arguments out of package-script banners.
await runCli(["provider", ...process.argv.slice(2)]);
