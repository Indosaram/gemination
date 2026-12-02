import { isAbsolute } from "node:path";
import { z } from "zod";

export const asideBinding = z.object({
  GEMINATION_ASIDE_BIN: z.string().refine(isAbsolute),
  GEMINATION_ASIDE_PROFILE: z.string().min(1).max(128).regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/),
  GEMINATION_GOOGLE_ACCOUNT: z.email().transform((email) => email.toLowerCase()),
  GEMINATION_ASIDE_MODE_ID: z.string().regex(/^[a-f0-9]{16}$/).optional(),
});

const browserOsEnv = [
  "PATH", "HOME", "TMPDIR", "TMP", "TEMP", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
  "USERPROFILE", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "APPDATA", "LOCALAPPDATA",
  "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
  "XDG_CACHE_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR", "DISPLAY", "WAYLAND_DISPLAY",
  "XAUTHORITY", "DBUS_SESSION_BUS_ADDRESS",
] as const;

export function selectEnvironment(names: readonly string[]): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of names) {
    const value = process.env[name];
    if (value) env[name] = value;
  }
  return env;
}

export function browserEnvironment(): Record<string, string> {
  return selectEnvironment(browserOsEnv);
}
