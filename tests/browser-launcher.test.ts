import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openGeminiLoginWindow } from "../src/browser-launcher.ts";
import * as desktop from "../src/setup-wizard.ts";

test("Studio can use the system browser when no Chromium exists, but not in place of a selected browser", () => {
  const root = mkdtempSync(join(tmpdir(), "gemination-studio-login-"));
  const url = "https://gemini.google.com/app";
  const keys = ["CI", "GEMINATION_NO_OPEN", "GEMINATION_BROWSER", "GEMINATION_CHROME_BIN", "GEMINATION_BROWSER_PROFILE_DIR"] as const;
  const previous = keys.map(key => [key, process.env[key]] as const);
  const which = spyOn(Bun, "which").mockReturnValue(null);
  const opener = spyOn(desktop, "openInBrowser").mockReturnValue(true);
  const spawn = spyOn(Bun, "spawn").mockImplementation(() => { throw new Error("No desktop launches in a unit test"); });
  try {
    for (const key of keys) delete process.env[key];
    expect(openGeminiLoginWindow(root, { url })).toMatchObject({ opened: true, usedMode: "system-browser" });
    expect(opener).toHaveBeenCalledWith(url);
    opener.mockClear();
    expect(() => openGeminiLoginWindow(root, { browser: "edge", url })).toThrow("--browser-bin");
    expect(opener).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    expect(readdirSync(root)).toEqual([]);
  } finally {
    which.mockRestore(); opener.mockRestore(); spawn.mockRestore();
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true });
  }
});
