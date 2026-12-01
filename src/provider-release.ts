import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFile } from "./config.ts";

export const GATEWAY_VERSION = "v4.33.0";
const releaseUrl = "https://github.com/zexadev/gemini-web2api-go/releases/download/" + GATEWAY_VERSION;
// SHA-256 of the upstream release assets, verified before every execution.
const digests: Readonly<Record<string, string | undefined>> = {
  "darwin_amd64": "417d813f812920dadd3085d4dea39910eb46b0473fde77cf6d696115eeb92c3c",
  "darwin_arm64": "8daacce85dce08baf893176837b2b326f5db22d980a615dd8f499032b45e785b",
  "linux_amd64": "f951a441e8c0988721a006fd4a648776ad587a97139b7cc62c345bc8b7909216",
  "linux_arm64": "60d193930c503bd7dd6d9338e35310f60a729361905d9da2f7b7e3d48869f18b",
  "windows_amd64.exe": "3cf387136c1d2a033c96f372732d38c580cabf842212ddb5d2d75cbd0716ebc1",
  "windows_arm64.exe": "d928e462c2a366f389a945759bb90cb6a8d1427c47c58236dc2e3306ffe304f8",
};

export class ProviderError extends Error {}

export async function ensureGatewayBinary(directory: string): Promise<string> {
  const os = process.platform === "win32" ? "windows" : process.platform;
  const arch = process.arch === "x64" ? "amd64" : process.arch;
  const target = os + "_" + arch + (os === "windows" ? ".exe" : "");
  const expected = digests[target];
  if (!expected) throw new ProviderError(`No gateway release for ${target}. Register an existing endpoint with 'provider omp <url>'.`);

  const asset = `gemini-web2api-go_${GATEWAY_VERSION}_${target}`;
  const path = join(directory, asset);
  const cached = existsSync(path);
  let bytes: Uint8Array;
  if (cached) {
    bytes = new Uint8Array(await Bun.file(path).arrayBuffer());
  } else {
    const response = await fetch(`${releaseUrl}/${asset}`, { signal: AbortSignal.timeout(120_000) });
    if (!response.ok) throw new ProviderError(`Download of ${asset} failed (HTTP ${response.status}).`);
    bytes = new Uint8Array(await response.arrayBuffer());
  }
  if (createHash("sha256").update(bytes).digest("hex") !== expected) {
    throw new ProviderError(`SHA-256 mismatch for ${cached ? path : asset}. Refusing to start this gateway.`);
  }
  if (!cached) atomicWriteFile(path, bytes, 0o700);
  return path;
}
