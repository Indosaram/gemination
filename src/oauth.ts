import { Database } from "bun:sqlite";
import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { atomicWriteFile, ensureDirSecure } from "./config.ts";
import type {
  AuditEntry,
  AuthorizationCodeRecord,
  GeminationConfig,
  OAuthClientRecord,
  PersistedOAuthState,
  TokenEndpointAuthMethod,
  TokenRecord,
} from "./types.ts";

const PIN_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const AUTH_CODE_TTL_MS = 5 * 60 * 1000;
const CONSENT_TTL_MS = 5 * 60 * 1000;
const MAX_PENDING_CONSENTS = 64;
const ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000;
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const REFRESH_ROTATION_GRACE_MS = 30 * 1000;
const ACCESS_TOKEN_ROTATION_GRACE_MS = 60 * 1000;
const MAX_REFRESH_GRACE_ENTRIES = 128;
const MAX_REDIRECT_URIS = 32;
const MAX_REDIRECT_URI_LEN = 2048;
const MAX_DYNAMIC_CLIENTS = 64;
const MAX_OAUTH_BODY_BYTES = 32_768;
const MAX_STATE_BYTES = 16_384;
const MAX_SCOPE_BYTES = 256;
const PIN_RATE_LIMIT_MAX = 5;
const PIN_RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000;
const DCR_RATE_LIMIT_MAX = 20;
const DCR_RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000;
const ALLOWED_SCOPES = ["mcp:tools", "offline_access"];
export const AGENT_MCP_CLIENT_ID = "gemination-agent-local";
const MAX_AGENT_ACCESS_TOKENS = 256;

const DEFAULT_REDIRECT_HOSTS = new Set([
  "oauth-redirect.googleusercontent.com",
  "oauth-redirect-sandbox.googleusercontent.com",
  "oauth-redirect-test.googleusercontent.com",
  "vertexaisearch.cloud.google.com",
]);

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function sha256Base64Url(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("base64url");
}

function hashWithSaltLegacy(salt: string, value: string): string {
  return createHash("sha256").update(`${salt}:${value}`, "utf8").digest("hex");
}

function hashPinScrypt(salt: string, value: string): string {
  return `scrypt$${scryptSync(value, salt, 32).toString("hex")}`;
}

function verifyPinHash(salt: string, candidate: string, storedHash: string): boolean {
  if (storedHash.startsWith("scrypt$")) {
    const expected = storedHash.slice("scrypt$".length);
    const derived = scryptSync(candidate, salt, 32).toString("hex");
    return constantTimeEqualHex(derived, expected);
  }
  return constantTimeEqualHex(hashWithSaltLegacy(salt, candidate), storedHash);
}

function constantTimeEqualHex(aHex: string, bHex: string): boolean {
  if (aHex.length !== bHex.length) return false;
  const a = Buffer.from(aHex, "hex");
  const b = Buffer.from(bHex, "hex");
  if (a.length !== b.length || a.length === 0) return false;
  return timingSafeEqual(a, b);
}

function constantTimeEqualUtf8(a: string, b: string): boolean {
  const aBuf = Buffer.from(a, "utf8");
  const bBuf = Buffer.from(b, "utf8");
  if (aBuf.length !== bBuf.length) return false;
  return timingSafeEqual(aBuf, bBuf);
}

function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

export function generateOwnerPin(): string {
  const bytes = randomBytes(12);
  let chars = "";
  for (let i = 0; i < 12; i += 1) {
    chars += PIN_ALPHABET[bytes[i]! % PIN_ALPHABET.length];
  }
  return `${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}`;
}

// Keys of the Korean 2-set layout, so a code typed while the Hangul input source is active still matches.
const HANGUL_JAMO_KEYS: Record<string, string> = {
  ㄱ: "r", ㄲ: "R", ㄳ: "rt", ㄴ: "s", ㄵ: "sw", ㄶ: "sg", ㄷ: "e", ㄸ: "E", ㄹ: "f", ㄺ: "fr", ㄻ: "fa",
  ㄼ: "fq", ㄽ: "ft", ㄾ: "fx", ㄿ: "fv", ㅀ: "fg", ㅁ: "a", ㅂ: "q", ㅃ: "Q", ㅄ: "qt", ㅅ: "t", ㅆ: "T",
  ㅇ: "d", ㅈ: "w", ㅉ: "W", ㅊ: "c", ㅋ: "z", ㅌ: "x", ㅍ: "v", ㅎ: "g", ㅏ: "k", ㅐ: "o", ㅑ: "i", ㅒ: "O",
  ㅓ: "j", ㅔ: "p", ㅕ: "u", ㅖ: "P", ㅗ: "h", ㅘ: "hk", ㅙ: "ho", ㅚ: "hl", ㅛ: "y", ㅜ: "n", ㅝ: "nj", ㅞ: "np",
  ㅟ: "nl", ㅠ: "b", ㅡ: "m", ㅢ: "ml", ㅣ: "l",
};
const HANGUL_INITIALS = "ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ";
const HANGUL_MEDIALS = "ㅏㅐㅑㅒㅓㅔㅕㅖㅗㅘㅙㅚㅛㅜㅝㅞㅟㅠㅡㅢㅣ";
const HANGUL_FINALS = ["", ..."ㄱㄲㄳㄴㄵㄶㄷㄹㄺㄻㄼㄽㄾㄿㅀㅁㅂㅄㅅㅆㅇㅈㅊㅋㅌㅍㅎ"];

function hangulToKeys(value: string): string {
  let out = "";
  for (const ch of value) {
    const code = ch.codePointAt(0)! - 0xac00;
    if (code >= 0 && code < 11172) {
      const jamo = HANGUL_INITIALS[Math.floor(code / 588)]! + HANGUL_MEDIALS[Math.floor((code % 588) / 28)]! + HANGUL_FINALS[code % 28]!;
      for (const j of jamo) out += HANGUL_JAMO_KEYS[j] ?? j;
    } else {
      out += HANGUL_JAMO_KEYS[ch] ?? ch;
    }
  }
  return out;
}

function normalizePinInput(pin: string): string {
  return pin.trim().toUpperCase();
}

// Only codes known to have been generated here use layout conversion.
// Custom and legacy hashes retain the original punctuation and spacing rules.
function generatedPinInput(pin: string): string {
  const raw = pin.trim();
  if (raw.length > 64) return "";
  const keys = hangulToKeys(raw.normalize("NFC")).replace(/[０-９Ａ-Ｚａ-ｚ－]/g,
    ch => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
  if (!/^[a-zA-Z0-9]{4}[- \u3000]?[a-zA-Z0-9]{4}[- \u3000]?[a-zA-Z0-9]{4}$/.test(keys)) return "";
  const chars = keys.toUpperCase().replace(/[- \u3000]/g, "");
  return `${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8)}`;
}

function pinCredentials(pin: string): Pick<PersistedOAuthState, "pinSalt" | "pinHash"> {
  const pinSalt = randomBytes(16).toString("hex");
  return { pinSalt, pinHash: hashPinScrypt(pinSalt, normalizePinInput(pin)) };
}

export function normalizeResourceUri(value: string): string {
  try {
    const parsed = new URL(value.trim());
    parsed.hash = "";
    const pathname = parsed.pathname.replace(/\/+$/, "") || "/";
    parsed.pathname = pathname === "/" ? "" : pathname;
    return parsed.toString().replace(/\/$/, "");
  } catch {
    return value.trim().replace(/\/+$/, "");
  }
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      Pragma: "no-cache",
      ...headers,
    },
  });
}

function oauthError(error: string, description: string, status = 400): Response {
  return jsonResponse({ error, error_description: description }, status);
}

export interface VerifyBearerResult {
  ok: true;
  authInfo: AuthInfo;
}

export interface VerifyBearerFailure {
  ok: false;
  status: 401;
  error: string;
  errorDescription: string;
  wwwAuthenticate: string;
}

export type OAuthLifecycleKind =
  | "registered"
  | "approved"
  | "denied"
  | "cancelled"
  | "token_issued"
  | "token_refreshed"
  | "token_refresh_grace"
  | "revoked"
  | "pin_rotated";

type RefreshGracePayload = {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: string;
};

type RefreshGraceEntry = {
  readonly clientId: string;
  readonly resource?: string;
  readonly expiresAt: number;
  readonly newRefreshHash: string;
  readonly previousAccessHash?: string;
  readonly payload: RefreshGracePayload;
};

export interface OAuthLifecycleEvent {
  ts: string;
  kind: OAuthLifecycleKind;
  detail: string;
  // The endpoint a consent event belongs to; absent events apply to every endpoint.
  resource?: string;
}

export interface SanitizedOAuthClient {
  clientId: string;
  clientName: string;
  createdAt: number;
  isStatic: boolean;
}

type ConsentRequest = {
  readonly client: OAuthClientRecord;
  readonly redirectUri: string;
  readonly scopes: string[];
  readonly state?: string;
  readonly codeChallenge?: string;
  readonly resource?: string;
};

type McpToolObservation = {
  readonly at: string;
  readonly clientId: string;
  readonly clientName: string;
};

export type OAuthSummary = {
  readonly clientCount: number;
  readonly activeTokenCount: number;
  readonly activeAccessTokenCount: number;
  readonly staticClientId?: string;
  readonly connectionState: "disconnected" | "approval_pending" | "token_issued" | "connected" | "denied" | "cancelled";
  readonly pendingConsentCount: number;
  readonly pendingTokenExchange: boolean;
  readonly lastSuccessfulMcpRequest: McpToolObservation | null;
};

function consentKey(request: ConsentRequest): string {
  return sha256Hex(JSON.stringify([
    request.client.clientId,
    request.redirectUri,
    request.state,
    request.codeChallenge,
    request.scopes,
    request.resource,
  ]));
}

const MAX_OAUTH_EVENTS = 25;

export class OAuthServer {
  private readonly statePath: string;
  private config: GeminationConfig;
  private state: PersistedOAuthState;
  private pinOverride?: Pick<PersistedOAuthState, "pinSalt" | "pinHash">;
  private readonly authCodes = new Map<string, AuthorizationCodeRecord>();
  private readonly pendingConsents = new Map<string, { readonly clientName: string; readonly expiresAt: number; readonly resource?: string }>();
  private readonly successfulMcpRequests = new Map<string, McpToolObservation>();
  private globalPinFailures: number[] = [];
  private dcrTimestamps: number[] = [];
  private readonly recentEvents: OAuthLifecycleEvent[] = [];
  // The latest consent decision per endpoint and the latest PIN rotation, kept
  // apart from recentEvents so other endpoints' events cannot evict them.
  private consentSeq = 0;
  private lastPinRotationSeq = 0;
  private readonly lastConsentDecisions = new Map<string | undefined, { readonly kind: OAuthLifecycleKind; readonly seq: number }>();
  private readonly refreshGrace = new Map<string, RefreshGraceEntry>();
  private onPinConsumed?: () => void;
  private auditCallback?: (entry: Omit<AuditEntry, "ts">) => void;

  constructor(configDir: string, config: GeminationConfig) {
    ensureDirSecure(configDir);
    this.statePath = join(configDir, "state.json");
    this.config = config;
    this.state = this.withStateLock(() => this.loadOrCreateState());
  }

  setOnPinConsumed(cb: () => void): void {
    this.onPinConsumed = cb;
  }

  setAuditLogger(cb: (entry: Omit<AuditEntry, "ts">) => void): void {
    this.auditCallback = cb;
  }

  private emitAudit(
    tool: string,
    ok: boolean,
    summary: string,
    options?: { clientId?: string; error?: string },
  ): void {
    this.auditCallback?.({
      tool,
      clientId: options?.clientId,
      ok,
      durationMs: 0,
      summary,
      error: options?.error,
    });
  }

  private pruneRefreshGrace(now: number): void {
    for (const [key, entry] of this.refreshGrace) {
      if (entry.expiresAt <= now) {
        this.refreshGrace.delete(key);
      }
    }
  }

  updateConfig(config: GeminationConfig): void {
    this.config = config;
  }

  private recordEvent(kind: OAuthLifecycleKind, detail: string, resource?: string, clientId?: string): void {
    this.recentEvents.unshift({
      ts: new Date().toISOString(),
      kind,
      detail,
      resource,
    });
    if (this.recentEvents.length > MAX_OAUTH_EVENTS) {
      this.recentEvents.length = MAX_OAUTH_EVENTS;
    }
    if (kind === "pin_rotated") {
      this.lastPinRotationSeq = ++this.consentSeq;
    } else if (kind === "approved" || kind === "denied" || kind === "cancelled") {
      this.lastConsentDecisions.set(resource, { kind, seq: ++this.consentSeq });
    }
    const ok = kind !== "denied" && kind !== "cancelled";
    this.emitAudit(`oauth:${kind}`, ok, detail, {
      clientId,
      error: ok ? undefined : kind,
    });
  }

  private pruneExpiredConsents(now: number): void {
    for (const [key, consent] of this.pendingConsents) {
      if (consent.expiresAt <= now) {
        this.pendingConsents.delete(key);
        this.recordEvent("cancelled", `${consent.clientName} 승인 요청 시간 만료`, consent.resource);
      }
    }
  }

  getRecentEvents(): OAuthLifecycleEvent[] {
    this.pruneExpiredConsents(Date.now());
    return [...this.recentEvents];
  }

  listClients(): SanitizedOAuthClient[] {
    return Object.values(this.state.clients)
      .map((client) => ({
        clientId: client.clientId,
        clientName: client.clientName,
        createdAt: client.createdAt,
        isStatic: Boolean(client.isStatic),
      }))
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  private readState(): PersistedOAuthState {
    const parsed = JSON.parse(readFileSync(this.statePath, "utf8")) as PersistedOAuthState;
    return {
      version: 1,
      pinSalt: parsed.pinSalt,
      pinHash: parsed.pinHash,
      generatedPin: parsed.generatedPin === true,
      clients: parsed.clients ?? {},
      tokens: parsed.tokens ?? {},
      revocationId: parsed.revocationId,
    };
  }

  private syncState(): void {
    const state = this.readState();
    // Pending codes are process-local, so a revoke must invalidate them even if no tokens were stored.
    if (state.revocationId !== this.state.revocationId) {
      this.authCodes.clear();
      this.successfulMcpRequests.clear();
    } else {
      for (const hash of this.successfulMcpRequests.keys()) {
        if (!state.tokens[hash]) this.successfulMcpRequests.delete(hash);
      }
    }
    this.state = state;
  }

  private withStateLock<T>(operation: () => T): T {
    // The lock serializes JSON updates across the serving process and local CLI.
    using lock = new Database(`${this.statePath}.lock`);
    lock.exec("PRAGMA busy_timeout = 5000");
    return lock.transaction(operation).immediate();
  }

  private withStateUpdate<T>(operation: () => T): T {
    return this.withStateLock(() => {
      this.syncState();
      return operation();
    });
  }

  private loadOrCreateState(): PersistedOAuthState {
    const envPin = process.env.GEMINATION_PIN?.trim();
    if (existsSync(this.statePath)) {
      if (envPin) this.pinOverride = pinCredentials(envPin);
      return this.readState();
    }

    const pin = envPin || generateOwnerPin();
    const state: PersistedOAuthState = {
      version: 1,
      ...pinCredentials(pin),
      generatedPin: !envPin,
      clients: {},
      tokens: {},
    };
    this.state = state;
    this.createStaticClientInMemory();
    this.persist();
    return state;
  }

  private persist(): void {
    const now = Date.now();
    for (const [hash, record] of Object.entries(this.state.tokens)) {
      if (record.revoked || record.expiresAt <= now) {
        delete this.state.tokens[hash];
        this.successfulMcpRequests.delete(hash);
      }
    }
    atomicWriteFile(this.statePath, `${JSON.stringify(this.state, null, 2)}\n`, 0o600);
  }

  private createStaticClientInMemory(): { clientId: string; clientSecret: string } {
    for (const [id, client] of Object.entries(this.state.clients)) {
      if (client.isStatic) {
        delete this.state.clients[id];
      }
    }
    const clientId = `gemination-static-${randomBytes(8).toString("hex")}`;
    const clientSecret = `gsec_${randomToken(24)}`;
    this.state.clients[clientId] = {
      clientId,
      clientName: "Gemination Static Client",
      redirectUris: [
        "https://vertexaisearch.cloud.google.com/oauth-redirect",
        "https://oauth-redirect.googleusercontent.com/r/gemination",
        "https://oauth-redirect-sandbox.googleusercontent.com/r/gemination",
        "http://127.0.0.1/callback",
        "http://localhost/callback",
      ],
      grantTypes: ["authorization_code", "refresh_token"],
      responseTypes: ["code"],
      tokenEndpointAuthMethod: "client_secret_post",
      clientSecretHash: sha256Hex(clientSecret),
      isStatic: true,
      createdAt: Date.now(),
    };
    return { clientId, clientSecret };
  }

  initializeFreshCredentials(): { pin: string; staticClientId: string; staticClientSecret: string } {
    const configured = process.env.GEMINATION_PIN?.trim();
    const pin = configured || generateOwnerPin();
    const pinState = { ...pinCredentials(pin), generatedPin: !configured };
    const { clientId, clientSecret } = this.withStateUpdate(() => {
      Object.assign(this.state, pinState);
      const creds = this.createStaticClientInMemory();
      this.persist();
      return creds;
    });
    this.pinOverride = undefined;
    this.clearPinFailures();
    return { pin, staticClientId: clientId, staticClientSecret: clientSecret };
  }

  resetPin(explicitPin?: string): string {
    const configured = explicitPin?.trim() || process.env.GEMINATION_PIN?.trim();
    const pin = configured || generateOwnerPin();
    const pinState = { ...pinCredentials(pin), generatedPin: !configured };
    this.withStateUpdate(() => {
      Object.assign(this.state, pinState);
      this.persist();
    });
    this.pinOverride = undefined;
    this.clearPinFailures();
    // A consent that expired unseen before this PIN is recorded as cancelled before the rotation.
    this.pruneExpiredConsents(Date.now());
    this.recordEvent("pin_rotated", "새 로컬 승인 코드(PIN) 발급됨");
    return pin;
  }

  rotateStaticClient(): { clientId: string; clientSecret: string } {
    return this.withStateUpdate(() => {
      const creds = this.createStaticClientInMemory();
      this.persist();
      return creds;
    });
  }

  getStaticClientId(): string | undefined {
    const found = Object.values(this.state.clients).find((c) => c.isStatic);
    return found?.clientId;
  }

  /**
   * Issue an access token for a locally hosted MCP server called by a remote
   * Gemini Agent. The plaintext token stays in the calling process only; state
   * stores its hash and the same revocation path as ordinary OAuth tokens.
   */
  issueAgentMcpToken(mcpUrl: string, options: { ttlMs?: number } = {}): { token: string; expiresAt: number } {
    const resource = normalizeResourceUri(mcpUrl);
    const ttlMs = options.ttlMs ?? ACCESS_TOKEN_TTL_MS;
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new Error("Invalid agent MCP token lifetime");
    const now = Date.now();
    return this.withStateUpdate(() => {
      if (!this.state.clients[AGENT_MCP_CLIENT_ID]) {
        this.state.clients[AGENT_MCP_CLIENT_ID] = {
          clientId: AGENT_MCP_CLIENT_ID,
          clientName: "Gemini Agent (local MCP)",
          redirectUris: [],
          grantTypes: ["client_credentials"],
          responseTypes: [],
          tokenEndpointAuthMethod: "none",
          createdAt: now,
        };
      }
      const active = Object.entries(this.state.tokens)
        .filter(([, record]) => record.clientId === AGENT_MCP_CLIENT_ID && record.kind === "access" && !record.revoked && record.expiresAt > now)
        .sort((a, b) => a[1].expiresAt - b[1].expiresAt);
      while (active.length >= MAX_AGENT_ACCESS_TOKENS) {
        const [hash, record] = active.shift()!;
        record.revoked = true;
        this.successfulMcpRequests.delete(hash);
      }
      const token = `gma_${randomToken(32)}`;
      const tokenHash = sha256Hex(token);
      const expiresAt = now + ttlMs;
      this.state.tokens[tokenHash] = {
        tokenHash, kind: "access", clientId: AGENT_MCP_CLIENT_ID,
        scopes: ["mcp:tools"], resource, expiresAt, revoked: false,
      };
      this.persist();
      return { token, expiresAt };
    });
  }

  recordSuccessfulMcpToolCall(authInfo: AuthInfo): void {
    const hash = sha256Hex(authInfo.token);
    const token = this.state.tokens[hash];
    const now = Date.now();
    if (!token || token.revoked || token.expiresAt <= now) return;
    this.successfulMcpRequests.set(hash, {
      at: new Date(now).toISOString(),
      clientId: token.clientId,
      clientName: this.state.clients[token.clientId]?.clientName ?? token.clientId,
    });
  }

  getSummary(context: { readonly publicBaseUrl?: string; readonly pinIssued?: boolean } = {}): OAuthSummary {
    this.syncState();
    const now = Date.now();
    this.pruneExpiredConsents(now);
    this.pruneExpiredAuthCodes(now);
    const { publicBaseUrl, pinIssued } = context;
    const matchesEndpoint = (resource?: string) => !publicBaseUrl || this.isResourceAcceptable(resource ?? null, publicBaseUrl);
    let activeTokenCount = 0;
    let activeAccessTokenCount = 0;
    let lastSuccessfulMcpRequest: McpToolObservation | null = null;
    for (const [hash, token] of Object.entries(this.state.tokens)) {
      if (token.revoked || token.expiresAt <= now) {
        this.successfulMcpRequests.delete(hash);
        continue;
      }
      activeTokenCount += 1;
      if (token.kind !== "access" || !matchesEndpoint(token.resource)) continue;
      activeAccessTokenCount += 1;
      const observed = this.successfulMcpRequests.get(hash);
      if (observed && (!lastSuccessfulMcpRequest || observed.at >= lastSuccessfulMcpRequest.at)) {
        lastSuccessfulMcpRequest = observed;
      }
    }

    let pendingConsentCount = 0;
    for (const consent of this.pendingConsents.values()) {
      if (matchesEndpoint(consent.resource)) pendingConsentCount += 1;
    }
    const pendingTokenExchange = Array.from(this.authCodes.values()).some((code) => matchesEndpoint(code.resource));
    let lastConsentActivity: OAuthLifecycleKind | undefined;
    let lastConsentSeq = this.lastPinRotationSeq;
    if (lastConsentSeq > 0) lastConsentActivity = "pin_rotated";
    for (const [resource, decision] of this.lastConsentDecisions) {
      if (decision.seq > lastConsentSeq && matchesEndpoint(resource)) {
        lastConsentActivity = decision.kind;
        lastConsentSeq = decision.seq;
      }
    }
    let connectionState: OAuthSummary["connectionState"] = "disconnected";
    if (lastSuccessfulMcpRequest) {
      connectionState = "connected";
    } else if (activeAccessTokenCount > 0) {
      connectionState = "token_issued";
    } else if (pendingConsentCount > 0 || pendingTokenExchange) {
      connectionState = "approval_pending";
    } else if (lastConsentActivity === "denied" || lastConsentActivity === "cancelled") {
      connectionState = lastConsentActivity;
    } else if (pinIssued) {
      connectionState = "approval_pending";
    }
    return {
      clientCount: Object.keys(this.state.clients).length,
      activeTokenCount,
      activeAccessTokenCount,
      staticClientId: this.getStaticClientId(),
      connectionState,
      pendingConsentCount,
      pendingTokenExchange,
      lastSuccessfulMcpRequest,
    };
  }

  revokeAllTokens(): number {
    const count = this.withStateUpdate(() => {
      const count = Object.keys(this.state.tokens).length;
      this.state.tokens = {};
      this.state.revocationId = randomToken();
      this.persist();
      this.successfulMcpRequests.clear();
      this.authCodes.clear();
      this.refreshGrace.clear();
      return count;
    });
    this.recordEvent("revoked", `모든 OAuth 토큰 ${count}건 폐기됨`);
    return count;
  }

  getProtectedResourceMetadata(baseUrl: string): Record<string, unknown> {
    const cleanBase = baseUrl.replace(/\/+$/, "");
    return {
      resource: `${cleanBase}/mcp`,
      authorization_servers: [cleanBase],
      bearer_methods_supported: ["header"],
      scopes_supported: ALLOWED_SCOPES,
    };
  }

  getAuthorizationServerMetadata(baseUrl: string): Record<string, unknown> {
    const cleanBase = baseUrl.replace(/\/+$/, "");
    return {
      issuer: cleanBase,
      authorization_endpoint: `${cleanBase}/oauth/authorize`,
      token_endpoint: `${cleanBase}/oauth/token`,
      registration_endpoint: `${cleanBase}/oauth/register`,
      revocation_endpoint: `${cleanBase}/oauth/revoke`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
      scopes_supported: ALLOWED_SCOPES,
    };
  }

  private async readBoundedText(req: Request, maxBytes = MAX_OAUTH_BODY_BYTES): Promise<string> {
    const contentLength = Number(req.headers.get("content-length") ?? "0");
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      throw new Error(`Request body exceeds ${maxBytes} bytes`);
    }
    const text = await req.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error(`Request body exceeds ${maxBytes} bytes`);
    }
    return text;
  }

  private isDcrRateLimited(now: number): boolean {
    this.dcrTimestamps = this.dcrTimestamps.filter((ts) => now - ts < DCR_RATE_LIMIT_WINDOW_MS);
    return this.dcrTimestamps.length >= DCR_RATE_LIMIT_MAX;
  }

  private getProtectedClientIds(now: number): Set<string> {
    const protectedIds = new Set<string>();
    for (const token of Object.values(this.state.tokens)) {
      if (!token.revoked && token.expiresAt > now) {
        protectedIds.add(token.clientId);
      }
    }
    for (const authCode of this.authCodes.values()) {
      if (!authCode.used && authCode.expiresAt > now) {
        protectedIds.add(authCode.clientId);
      }
    }
    return protectedIds;
  }

  private evictOldestDynamicClientsIfNeeded(now: number): boolean {
    const dynamic = Object.values(this.state.clients).filter((c) => !c.isStatic);
    if (dynamic.length < MAX_DYNAMIC_CLIENTS) {
      return true;
    }

    const protectedIds = this.getProtectedClientIds(now);
    const evictable = dynamic
      .filter((c) => !protectedIds.has(c.clientId))
      .sort((a, b) => a.createdAt - b.createdAt);

    let remaining = dynamic.length;
    for (const candidate of evictable) {
      if (remaining < MAX_DYNAMIC_CLIENTS) break;
      delete this.state.clients[candidate.clientId];
      remaining -= 1;
    }

    return remaining < MAX_DYNAMIC_CLIENTS;
  }

  isRedirectUriAllowed(uriString: string): boolean {
    if (!uriString || uriString.length > MAX_REDIRECT_URI_LEN) {
      return false;
    }
    let parsed: URL;
    try {
      parsed = new URL(uriString);
    } catch {
      return false;
    }
    if (parsed.hash || parsed.username || parsed.password) {
      return false;
    }
    const hostname = parsed.hostname.toLowerCase();
    if (parsed.protocol === "http:") {
      return hostname === "127.0.0.1" || hostname === "localhost";
    }
    if (parsed.protocol !== "https:") {
      return false;
    }
    if (DEFAULT_REDIRECT_HOSTS.has(hostname)) {
      return true;
    }
    return this.config.extraRedirectHosts.some((allowed) => allowed.toLowerCase() === hostname);
  }

  async handleRegister(req: Request): Promise<Response> {
    const now = Date.now();
    if (this.isDcrRateLimited(now)) {
      return oauthError("slow_down", "Too many client registration requests. Try again later.", 429);
    }
    this.dcrTimestamps.push(now);

    let body: Record<string, unknown>;
    try {
      const rawText = await this.readBoundedText(req);
      const parsed = JSON.parse(rawText) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return oauthError("invalid_client_metadata", "Registration payload must be a JSON object", 400);
      }
      body = parsed as Record<string, unknown>;
    } catch (err) {
      const msg = err instanceof Error && err.message.includes("exceeds")
        ? err.message
        : "Invalid JSON body";
      return oauthError("invalid_client_metadata", msg, 400);
    }

    const rawRedirectUris = body.redirect_uris;
    if (!Array.isArray(rawRedirectUris) || rawRedirectUris.length === 0) {
      return oauthError("invalid_redirect_uri", "redirect_uris must be a non-empty array", 400);
    }
    if (rawRedirectUris.length > MAX_REDIRECT_URIS) {
      return oauthError(
        "invalid_redirect_uri",
        `Too many redirect_uris (max ${MAX_REDIRECT_URIS})`,
        400,
      );
    }

    const redirectUris: string[] = [];
    for (const entry of rawRedirectUris) {
      if (typeof entry !== "string" || !this.isRedirectUriAllowed(entry)) {
        return oauthError(
          "invalid_redirect_uri",
          `Redirect URI is not allowed: ${String(entry)}`,
          400,
        );
      }
      if (!redirectUris.includes(entry)) {
        redirectUris.push(entry);
      }
    }

    const rawAuthMethod = body.token_endpoint_auth_method;
    let tokenEndpointAuthMethod: TokenEndpointAuthMethod = "none";
    if (rawAuthMethod !== undefined) {
      if (
        rawAuthMethod !== "none"
        && rawAuthMethod !== "client_secret_post"
        && rawAuthMethod !== "client_secret_basic"
      ) {
        return oauthError(
          "invalid_client_metadata",
          `Unsupported token_endpoint_auth_method: ${String(rawAuthMethod)}`,
          400,
        );
      }
      tokenEndpointAuthMethod = rawAuthMethod;
    }

    const grantTypes = Array.isArray(body.grant_types) && body.grant_types.length > 0
      ? body.grant_types.filter((g): g is string => typeof g === "string")
      : ["authorization_code", "refresh_token"];
    if (!grantTypes.includes("authorization_code")) {
      return oauthError("invalid_client_metadata", "grant_types must include authorization_code", 400);
    }

    const responseTypes = Array.isArray(body.response_types) && body.response_types.length > 0
      ? body.response_types.filter((r): r is string => typeof r === "string")
      : ["code"];
    if (!responseTypes.includes("code")) {
      return oauthError("invalid_client_metadata", "response_types must include code", 400);
    }

    const clientName = typeof body.client_name === "string" && body.client_name.trim()
      ? body.client_name.trim().slice(0, 120)
      : "Gemini MCP Client";

    const clientId = `gem_${randomBytes(12).toString("hex")}`;
    let plainSecret: string | undefined;
    let clientSecretHash: string | undefined;
    if (tokenEndpointAuthMethod !== "none") {
      plainSecret = `gsec_${randomToken(24)}`;
      clientSecretHash = sha256Hex(plainSecret);
    }

    const record: OAuthClientRecord = {
      clientId,
      clientName,
      redirectUris,
      grantTypes,
      responseTypes,
      tokenEndpointAuthMethod,
      clientSecretHash,
      createdAt: Date.now(),
    };
    const registered = this.withStateUpdate(() => {
      if (!this.evictOldestDynamicClientsIfNeeded(now)) return false;
      this.state.clients[clientId] = record;
      this.persist();
      return true;
    });
    if (!registered) {
      return oauthError(
        "temporarily_unavailable",
        "Maximum active dynamic OAuth clients reached. Revoke an unused session before registering another client.",
        503,
      );
    }
    this.recordEvent("registered", `${clientName} (${clientId}) 클라이언트 등록됨`);

    const responsePayload: Record<string, unknown> = {
      client_id: clientId,
      client_name: clientName,
      redirect_uris: redirectUris,
      grant_types: grantTypes,
      response_types: responseTypes,
      token_endpoint_auth_method: tokenEndpointAuthMethod,
      client_id_issued_at: Math.floor(record.createdAt / 1000),
    };
    if (plainSecret) {
      responsePayload.client_secret = plainSecret;
      responsePayload.client_secret_expires_at = 0;
    }

    return jsonResponse(responsePayload, 201);
  }

  private isResourceAcceptable(resourceParam: string | null, baseUrl: string): boolean {
    if (!resourceParam) return true;
    const normalized = normalizeResourceUri(resourceParam);
    const cleanBase = normalizeResourceUri(baseUrl);
    const mcpResource = normalizeResourceUri(`${cleanBase}/mcp`);
    return normalized === mcpResource || normalized === cleanBase;
  }

  private validateAuthorizeParams(params: {
    responseType: string | null;
    clientId: string | null;
    redirectUri: string | null;
    state: string | null;
    codeChallenge: string | null;
    codeChallengeMethod: string | null;
    scope: string | null;
    resource: string | null;
  }, baseUrl: string):
    | ({ ok: true } & ConsentRequest)
    | { ok: false; response: Response } {
    if (!params.clientId) {
      return { ok: false, response: oauthError("invalid_request", "Missing client_id", 400) };
    }
    this.syncState();
    const client = this.state.clients[params.clientId];
    if (!client) {
      return { ok: false, response: oauthError("invalid_client", "Unknown client_id", 400) };
    }
    if (!params.redirectUri) {
      return { ok: false, response: oauthError("invalid_request", "Missing redirect_uri", 400) };
    }
    if (!client.redirectUris.includes(params.redirectUri)) {
      return { ok: false, response: oauthError("invalid_request", "redirect_uri does not match registered client", 400) };
    }
    if (params.responseType !== "code") {
      return { ok: false, response: oauthError("unsupported_response_type", "Only response_type=code is supported", 400) };
    }
    if (params.state && Buffer.byteLength(params.state, "utf8") > MAX_STATE_BYTES) {
      return { ok: false, response: oauthError("invalid_request", `state exceeds ${MAX_STATE_BYTES} bytes`, 400) };
    }
    if (client.tokenEndpointAuthMethod === "none" && !params.codeChallenge) {
      return { ok: false, response: oauthError("invalid_request", "PKCE code_challenge is required for public clients", 400) };
    }
    if (params.codeChallenge) {
      const method = params.codeChallengeMethod ?? "plain";
      if (method !== "S256") {
        return { ok: false, response: oauthError("invalid_request", "Only code_challenge_method=S256 is supported", 400) };
      }
    }
    if (!this.isResourceAcceptable(params.resource, baseUrl)) {
      return { ok: false, response: oauthError("invalid_target", "Requested resource does not match this MCP server", 400) };
    }

    if (params.scope && Buffer.byteLength(params.scope, "utf8") > MAX_SCOPE_BYTES) {
      return { ok: false, response: oauthError("invalid_scope", `scope exceeds ${MAX_SCOPE_BYTES} bytes`, 400) };
    }
    const requestedScopes = (params.scope ?? "mcp:tools")
      .split(/\s+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (requestedScopes.length > 8) {
      return { ok: false, response: oauthError("invalid_scope", "Too many requested scopes", 400) };
    }
    const scopes = requestedScopes.length > 0 ? requestedScopes : ["mcp:tools"];

    return {
      ok: true,
      client,
      redirectUri: params.redirectUri,
      scopes,
      state: params.state ?? undefined,
      codeChallenge: params.codeChallenge ?? undefined,
      resource: params.resource ? normalizeResourceUri(params.resource) : normalizeResourceUri(`${baseUrl}/mcp`),
    };
  }

  private renderConsentPage(opts: {
    client: OAuthClientRecord;
    redirectUri: string;
    state?: string;
    codeChallenge?: string;
    codeChallengeMethod?: string;
    scope: string;
    resource?: string;
    errorMessage?: string;
    status?: number;
  }): Response {
    const rootsHtml = this.config.roots.map((r) => `<li><code>${escapeHtml(r)}</code></li>`).join("");
    const capabilities = [
      "Read / Search files in workspace",
      this.config.allowWrite ? "Write / Edit files in workspace" : "Read-only filesystem (writes disabled)",
      this.config.allowShell ? "Run shell commands & processes" : "Shell execution disabled",
    ].map((c) => `<li>${escapeHtml(c)}</li>`).join("");

    const errorBlock = opts.errorMessage
      ? `<div class="error" role="alert">${escapeHtml(opts.errorMessage)}</div>`
      : "";

    const hiddenFields = [
      ["response_type", "code"],
      ["client_id", opts.client.clientId],
      ["redirect_uri", opts.redirectUri],
      ["scope", opts.scope],
      ...(opts.state !== undefined ? [["state", opts.state]] : []),
      ...(opts.codeChallenge !== undefined ? [["code_challenge", opts.codeChallenge]] : []),
      ...(opts.codeChallengeMethod !== undefined ? [["code_challenge_method", opts.codeChallengeMethod]] : []),
      ...(opts.resource !== undefined ? [["resource", opts.resource]] : []),
    ]
      .map(([k, v]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}">`)
      .join("\n        ");

    const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Authorize Gemination Local MCP</title>
  <style>
    :root { color-scheme: dark; }
    body {
      margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #0d1117; color: #e6edf3; display: flex; min-height: 100vh;
      align-items: center; justify-content: center; padding: 24px;
    }
    .card {
      width: 100%; max-width: 520px; background: #161b22; border: 1px solid #30363d;
      border-radius: 14px; padding: 28px; box-sizing: border-box;
    }
    h1 { margin: 0 0 8px; font-size: 20px; }
    .sub { margin: 0 0 18px; color: #8b949e; font-size: 14px; line-height: 1.5; }
    .box {
      background: #0d1117; border: 1px solid #21262d; border-radius: 10px;
      padding: 14px 16px; margin-bottom: 16px; font-size: 13px;
    }
    .label { color: #8b949e; font-size: 12px; margin-bottom: 4px; text-transform: uppercase; letter-spacing: 0.04em; }
    ul { margin: 6px 0 0; padding-left: 18px; }
    li { margin: 4px 0; word-break: break-all; }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; color: #79c0ff; overflow-wrap: anywhere; }
    .error {
      background: rgba(248, 81, 73, 0.14); border: 1px solid #f85149; color: #ffb4ae;
      border-radius: 8px; padding: 10px 12px; margin-bottom: 14px; font-size: 13px;
    }
    label { display: block; font-size: 13px; font-weight: 600; margin-bottom: 6px; }
    input#pin {
      width: 100%; box-sizing: border-box; padding: 11px 12px; border-radius: 8px;
      border: 1px solid #30363d; background: #0d1117; color: #e6edf3; font-size: 15px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: 0.06em;
    }
    .actions { display: flex; gap: 10px; margin-top: 16px; }
    button {
      flex: 1; padding: 11px 16px; border-radius: 8px; border: 1px solid transparent;
      font-size: 14px; font-weight: 600; cursor: pointer;
    }
    .approve { background: #238636; color: #ffffff; }
    .deny { background: #21262d; border-color: #30363d; color: #e6edf3; }
  </style>
</head>
<body>
  <main class="card">
    <h1>Authorize Local PC Access</h1>
    <p class="sub">
      <strong>${escapeHtml(opts.client.clientName)}</strong> (<code>${escapeHtml(opts.client.clientId)}</code>)
      requests access to your local machine via Gemination MCP.
    </p>
    ${errorBlock}
    <div class="box">
      <div class="label">Redirect Destination</div>
      <code>${escapeHtml(opts.redirectUri)}</code>
    </div>
    <div class="box">
      <div class="label">Allowed Workspace Roots</div>
      <ul>${rootsHtml}</ul>
    </div>
    <div class="box">
      <div class="label">Enabled Capabilities</div>
      <ul>${capabilities}</ul>
    </div>
    <form method="post" action="/oauth/authorize">
      ${hiddenFields}
      <label for="pin">Local Owner Approval Code (from terminal or Gemination Studio)</label>
      <input id="pin" name="pin" type="password" autocomplete="one-time-code" autocorrect="off" spellcheck="false" placeholder="XXXX-XXXX-XXXX" autofocus>
      <div class="actions">
        <button class="approve" type="submit" name="decision" value="approve">Approve Connection</button>
        <button class="deny" type="submit" name="decision" value="deny">Deny</button>
      </div>
    </form>
  </main>
</body>
</html>`;

    const redirectOrigin = new URL(opts.redirectUri).origin;

    return new Response(html, {
      status: opts.status ?? 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'self' ${redirectOrigin} https:`,
        "X-Frame-Options": "DENY",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  handleAuthorizeGet(url: URL, baseUrl: string): Response {
    const sp = url.searchParams;
    const validated = this.validateAuthorizeParams({
      responseType: sp.get("response_type"),
      clientId: sp.get("client_id"),
      redirectUri: sp.get("redirect_uri"),
      state: sp.get("state"),
      codeChallenge: sp.get("code_challenge"),
      codeChallengeMethod: sp.get("code_challenge_method"),
      scope: sp.get("scope"),
      resource: sp.get("resource"),
    }, baseUrl);

    if (!validated.ok) return validated.response;
    const now = Date.now();
    this.pruneExpiredConsents(now);
    const key = consentKey(validated);
    if (!this.pendingConsents.has(key) && this.pendingConsents.size < MAX_PENDING_CONSENTS) {
      this.pendingConsents.set(key, { clientName: validated.client.clientName, expiresAt: now + CONSENT_TTL_MS, resource: validated.resource });
    }

    return this.renderConsentPage({
      client: validated.client,
      redirectUri: validated.redirectUri,
      state: validated.state,
      codeChallenge: validated.codeChallenge,
      codeChallengeMethod: validated.codeChallenge ? "S256" : undefined,
      scope: validated.scopes.join(" "),
      resource: sp.get("resource") ?? undefined,
    });
  }

  private isRateLimited(now: number): boolean {
    this.globalPinFailures = this.globalPinFailures.filter((ts) => now - ts < PIN_RATE_LIMIT_WINDOW_MS);
    return this.globalPinFailures.length >= PIN_RATE_LIMIT_MAX;
  }

  private recordPinFailure(now: number): void {
    this.globalPinFailures = this.globalPinFailures.filter((ts) => now - ts < PIN_RATE_LIMIT_WINDOW_MS);
    this.globalPinFailures.push(now);
  }

  private clearPinFailures(): void {
    this.globalPinFailures = [];
  }

  private pruneExpiredAuthCodes(now: number): void {
    for (const [hash, record] of this.authCodes.entries()) {
      if (record.used || record.expiresAt <= now) {
        this.authCodes.delete(hash);
      }
    }
  }

  private buildRedirectResponse(redirectUri: string, params: Record<string, string | undefined>): Response {
    const target = new URL(redirectUri);
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined) {
        target.searchParams.set(k, v);
      }
    }
    return new Response(null, {
      status: 302,
      headers: {
        Location: target.toString(),
        "Cache-Control": "no-store",
      },
    });
  }

  private async parseFormOrJson(req: Request): Promise<Record<string, string>> {
    const contentType = req.headers.get("content-type")?.toLowerCase() ?? "";
    const text = await this.readBoundedText(req);
    if (contentType.includes("application/json")) {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === "string") out[k] = v;
      }
      return out;
    }
    const params = new URLSearchParams(text);
    const out: Record<string, string> = {};
    for (const [k, v] of params.entries()) {
      out[k] = v;
    }
    return out;
  }

  async handleAuthorizePost(req: Request, baseUrl: string): Promise<Response> {
    let fields: Record<string, string>;
    try {
      fields = await this.parseFormOrJson(req);
    } catch {
      return oauthError("invalid_request", "Invalid authorize form body", 400);
    }

    const validated = this.validateAuthorizeParams({
      responseType: fields.response_type ?? "code",
      clientId: fields.client_id ?? null,
      redirectUri: fields.redirect_uri ?? null,
      state: fields.state ?? null,
      codeChallenge: fields.code_challenge ?? null,
      codeChallengeMethod: fields.code_challenge_method ?? null,
      scope: fields.scope ?? null,
      resource: fields.resource ?? null,
    }, baseUrl);

    if (!validated.ok) return validated.response;
    const now = Date.now();
    this.pruneExpiredConsents(now);
    const key = consentKey(validated);

    if (fields.decision === "deny") {
      this.pendingConsents.delete(key);
      this.recordEvent("denied", `${validated.client.clientName} 접근 요청 거부됨`, validated.resource);
      return this.buildRedirectResponse(validated.redirectUri, {
        error: "access_denied",
        error_description: "The local owner denied access",
        state: validated.state,
      });
    }

    if (this.isRateLimited(now)) {
      return this.renderConsentPage({
        client: validated.client,
        redirectUri: validated.redirectUri,
        state: validated.state,
        codeChallenge: validated.codeChallenge,
        codeChallengeMethod: validated.codeChallenge ? "S256" : undefined,
        scope: validated.scopes.join(" "),
        resource: fields.resource,
        errorMessage: "Too many failed approval code attempts. Wait 5 minutes and try again.",
        status: 429,
      });
    }

    const pinInput = !this.pinOverride && this.state.generatedPin
      ? generatedPinInput(fields.pin ?? "")
      : normalizePinInput(fields.pin ?? "");
    const { pinSalt, pinHash } = this.pinOverride ?? this.state;
    if (!pinInput || !verifyPinHash(pinSalt, pinInput, pinHash)) {
      this.recordPinFailure(now);
      return this.renderConsentPage({
        client: validated.client,
        redirectUri: validated.redirectUri,
        state: validated.state,
        codeChallenge: validated.codeChallenge,
        codeChallengeMethod: validated.codeChallenge ? "S256" : undefined,
        scope: validated.scopes.join(" "),
        resource: fields.resource,
        errorMessage: "Invalid local approval code.",
        status: 401,
      });
    }

    this.pendingConsents.delete(key);
    this.clearPinFailures();
    this.pruneExpiredAuthCodes(now);
    const code = randomToken(32);
    this.authCodes.set(sha256Hex(code), {
      codeHash: sha256Hex(code),
      clientId: validated.client.clientId,
      redirectUri: validated.redirectUri,
      codeChallenge: validated.codeChallenge,
      codeChallengeMethod: validated.codeChallenge ? "S256" : undefined,
      scopes: validated.scopes,
      resource: validated.resource,
      expiresAt: now + AUTH_CODE_TTL_MS,
      used: false,
    });
    this.recordEvent("approved", `${validated.client.clientName} PIN 승인 완료`, validated.resource);

    if (!process.env.GEMINATION_PIN?.trim()) {
      this.resetPin();
      this.onPinConsumed?.();
    }

    return this.buildRedirectResponse(validated.redirectUri, {
      code,
      state: validated.state,
    });
  }

  private authenticateTokenClient(
    req: Request,
    fields: Record<string, string>,
    fallbackClientId?: string,
  ): { ok: true; client: OAuthClientRecord } | { ok: false; response: Response } {
    let basicClientId: string | undefined;
    let basicClientSecret: string | undefined;
    const authHeader = req.headers.get("authorization");
    if (authHeader && authHeader.toLowerCase().startsWith("basic ")) {
      try {
        const decoded = Buffer.from(authHeader.slice(6).trim(), "base64").toString("utf8");
        const colonIdx = decoded.indexOf(":");
        if (colonIdx !== -1) {
          basicClientId = decodeURIComponent(decoded.slice(0, colonIdx));
          basicClientSecret = decodeURIComponent(decoded.slice(colonIdx + 1));
        }
      } catch {
        return { ok: false, response: oauthError("invalid_client", "Malformed Basic authorization header", 401) };
      }
    }

    const clientId = basicClientId ?? fields.client_id ?? fallbackClientId;
    if (!clientId) {
      return { ok: false, response: oauthError("invalid_client", "Missing client_id", 401) };
    }
    const client = this.state.clients[clientId];
    if (!client) {
      return { ok: false, response: oauthError("invalid_client", "Unknown client_id", 401) };
    }

    if (client.tokenEndpointAuthMethod === "none") {
      return { ok: true, client };
    }

    const providedSecret = basicClientSecret ?? fields.client_secret;
    if (!providedSecret || !client.clientSecretHash) {
      return { ok: false, response: oauthError("invalid_client", "Missing client_secret", 401) };
    }
    if (!constantTimeEqualHex(sha256Hex(providedSecret), client.clientSecretHash)) {
      return { ok: false, response: oauthError("invalid_client", "Invalid client_secret", 401) };
    }
    return { ok: true, client };
  }

  private issueTokenPair(
    clientId: string,
    scopes: string[],
    resource: string | undefined,
    previousAccessHash?: string,
  ): { accessToken: string; refreshToken: string; expiresIn: number } {
    const now = Date.now();
    const accessToken = `gma_${randomToken(32)}`;
    const refreshToken = `gmr_${randomToken(32)}`;
    const accessHash = sha256Hex(accessToken);
    const refreshHash = sha256Hex(refreshToken);

    this.state.tokens[accessHash] = {
      tokenHash: accessHash,
      kind: "access",
      clientId,
      scopes,
      resource,
      expiresAt: now + ACCESS_TOKEN_TTL_MS,
      revoked: false,
      previousAccessHash,
    };
    this.state.tokens[refreshHash] = {
      tokenHash: refreshHash,
      kind: "refresh",
      clientId,
      scopes,
      resource,
      expiresAt: now + REFRESH_TOKEN_TTL_MS,
      revoked: false,
      pairedAccessHash: accessHash,
    };
    this.persist();
    return {
      accessToken,
      refreshToken,
      expiresIn: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
    };
  }

  async handleToken(req: Request, baseUrl: string): Promise<Response> {
    let fields: Record<string, string>;
    try {
      fields = await this.parseFormOrJson(req);
    } catch {
      return oauthError("invalid_request", "Malformed token request body", 400);
    }

    return this.withStateUpdate(() => this.exchangeToken(req, baseUrl, fields));
  }

  private exchangeToken(req: Request, baseUrl: string, fields: Record<string, string>): Response {
    const grantType = fields.grant_type;
    if (grantType === "authorization_code") {
      const code = fields.code;
      if (!code) {
        return oauthError("invalid_request", "Missing authorization code", 400);
      }
      const codeHash = sha256Hex(code);
      const codeRecord = this.authCodes.get(codeHash);
      if (!codeRecord || codeRecord.used || codeRecord.expiresAt <= Date.now()) {
        this.authCodes.delete(codeHash);
        return oauthError("invalid_grant", "Authorization code is invalid, expired, or already used", 400);
      }
      // Single-use code: mark used immediately before remaining checks.
      codeRecord.used = true;
      this.authCodes.delete(codeHash);

      const clientAuth = this.authenticateTokenClient(req, fields, codeRecord.clientId);
      if (!clientAuth.ok) return clientAuth.response;
      if (clientAuth.client.clientId !== codeRecord.clientId) {
        return oauthError("invalid_grant", "Authorization code was issued to another client", 400);
      }

      if (!fields.redirect_uri || fields.redirect_uri !== codeRecord.redirectUri) {
        return oauthError("invalid_grant", "redirect_uri mismatch", 400);
      }

      if (codeRecord.codeChallenge) {
        const verifier = fields.code_verifier;
        if (!verifier) {
          return oauthError("invalid_grant", "Missing PKCE code_verifier", 400);
        }
        const computed = sha256Base64Url(verifier);
        if (!constantTimeEqualUtf8(computed, codeRecord.codeChallenge)) {
          return oauthError("invalid_grant", "PKCE code_verifier verification failed", 400);
        }
      }

      let boundResource = codeRecord.resource;
      if (fields.resource) {
        const normalizedReqResource = normalizeResourceUri(fields.resource);
        if (!this.isResourceAcceptable(fields.resource, baseUrl)) {
          return oauthError("invalid_target", "Requested resource is not valid for this server", 400);
        }
        if (boundResource && boundResource !== normalizedReqResource) {
          return oauthError("invalid_target", "Requested resource does not match authorization request", 400);
        }
        boundResource = normalizedReqResource;
      }

      const issued = this.issueTokenPair(clientAuth.client.clientId, codeRecord.scopes, boundResource);
      this.recordEvent("token_issued", `${clientAuth.client.clientName} 액세스 토큰 발급됨`);
      return jsonResponse({
        access_token: issued.accessToken,
        token_type: "Bearer",
        expires_in: issued.expiresIn,
        refresh_token: issued.refreshToken,
        scope: codeRecord.scopes.join(" "),
      });
    }

    if (grantType === "refresh_token") {
      const now = Date.now();
      this.pruneRefreshGrace(now);
      const refreshToken = fields.refresh_token;
      if (!refreshToken) {
        this.emitAudit("oauth:token_error", false, "Missing refresh_token", { error: "invalid_request" });
        return oauthError("invalid_request", "Missing refresh_token", 400);
      }
      const refreshHash = sha256Hex(refreshToken);
      const record = this.state.tokens[refreshHash];
      if (!record || record.kind !== "refresh" || record.revoked || record.expiresAt <= now) {
        const grace = this.refreshGrace.get(refreshHash);
        if (grace && grace.expiresAt > now) {
          const clientAuth = this.authenticateTokenClient(req, fields, grace.clientId);
          if (!clientAuth.ok) {
            this.emitAudit("oauth:token_error", false, "Refresh grace client authentication failed", {
              clientId: grace.clientId,
              error: "invalid_client",
            });
            return clientAuth.response;
          }
          if (clientAuth.client.clientId !== grace.clientId) {
            this.emitAudit("oauth:token_error", false, "Refresh grace token belongs to another client", {
              clientId: clientAuth.client.clientId,
              error: "invalid_grant",
            });
            return oauthError("invalid_grant", "Refresh token belongs to another client", 400);
          }
          if (fields.resource) {
            const normalizedReqResource = normalizeResourceUri(fields.resource);
            if (grace.resource && grace.resource !== normalizedReqResource) {
              this.emitAudit("oauth:token_error", false, "Refresh grace resource mismatch", {
                clientId: grace.clientId,
                error: "invalid_target",
              });
              return oauthError("invalid_target", "Requested resource does not match token grant", 400);
            }
          }
          const activeNew = this.state.tokens[grace.newRefreshHash];
          if (activeNew && activeNew.kind === "refresh" && !activeNew.revoked && activeNew.expiresAt > now) {
            this.recordEvent("token_refresh_grace", `${grace.clientId} 토큰 갱신 유예 재응답됨`, grace.resource, grace.clientId);
            return jsonResponse(grace.payload);
          }
          this.refreshGrace.delete(refreshHash);
        }
        this.emitAudit("oauth:token_error", false, "Refresh token is invalid, expired, or revoked", {
          clientId: record?.clientId,
          error: "invalid_grant",
        });
        return oauthError("invalid_grant", "Refresh token is invalid, expired, or revoked", 400);
      }

      const clientAuth = this.authenticateTokenClient(req, fields, record.clientId);
      if (!clientAuth.ok) {
        this.emitAudit("oauth:token_error", false, "Refresh token client authentication failed", {
          clientId: record.clientId,
          error: "invalid_client",
        });
        return clientAuth.response;
      }
      if (clientAuth.client.clientId !== record.clientId) {
        this.emitAudit("oauth:token_error", false, "Refresh token belongs to another client", {
          clientId: clientAuth.client.clientId,
          error: "invalid_grant",
        });
        return oauthError("invalid_grant", "Refresh token belongs to another client", 400);
      }

      if (fields.resource) {
        const normalizedReqResource = normalizeResourceUri(fields.resource);
        if (record.resource && record.resource !== normalizedReqResource) {
          this.emitAudit("oauth:token_error", false, "Requested resource does not match token grant", {
            clientId: record.clientId,
            error: "invalid_target",
          });
          return oauthError("invalid_target", "Requested resource does not match token grant", 400);
        }
      }

      // Rotate the refresh token and shorten the paired access token to a brief
      // grace window so requests sent with the just-rotated bearer token can
      // finish while the client propagates the new token.
      record.revoked = true;
      const previousAccessHash = record.pairedAccessHash;
      if (previousAccessHash && this.state.tokens[previousAccessHash]) {
        const paired = this.state.tokens[previousAccessHash]!;
        if (!paired.revoked && paired.expiresAt > now) {
          paired.expiresAt = Math.min(paired.expiresAt, now + ACCESS_TOKEN_ROTATION_GRACE_MS);
        }
      }
      delete this.state.tokens[refreshHash];

      const issued = this.issueTokenPair(record.clientId, record.scopes, record.resource, previousAccessHash);
      const payload: RefreshGracePayload = {
        access_token: issued.accessToken,
        token_type: "Bearer",
        expires_in: issued.expiresIn,
        refresh_token: issued.refreshToken,
        scope: record.scopes.join(" "),
      };
      if (this.refreshGrace.size >= MAX_REFRESH_GRACE_ENTRIES) {
        const oldestKey = this.refreshGrace.keys().next().value;
        if (oldestKey) this.refreshGrace.delete(oldestKey);
      }
      this.refreshGrace.set(refreshHash, {
        clientId: record.clientId,
        resource: record.resource,
        expiresAt: now + REFRESH_ROTATION_GRACE_MS,
        newRefreshHash: sha256Hex(issued.refreshToken),
        previousAccessHash,
        payload,
      });
      this.recordEvent("token_refreshed", `${record.clientId} 토큰 갱신됨`, record.resource, record.clientId);
      return jsonResponse(payload);
    }

    return oauthError("unsupported_grant_type", `Unsupported grant_type: ${String(grantType)}`, 400);
  }

  async handleRevoke(req: Request): Promise<Response> {
    let fields: Record<string, string>;
    try {
      fields = await this.parseFormOrJson(req);
    } catch {
      return oauthError("invalid_request", "Malformed revoke body", 400);
    }
    const token = fields.token;
    if (token) {
      this.withStateUpdate(() => {
        const hash = sha256Hex(token);
        const record = this.state.tokens[hash];
        if (!record) return;

        const revokeAccessChain = (accessHash: string, seen = new Set<string>()): void => {
          if (seen.has(accessHash)) return;
          seen.add(accessHash);
          const access = this.state.tokens[accessHash];
          if (!access || access.kind !== "access") return;
          access.revoked = true;
          if (access.previousAccessHash) {
            revokeAccessChain(access.previousAccessHash, seen);
          }
        };

        record.revoked = true;
        if (record.kind === "refresh" && record.pairedAccessHash) {
          revokeAccessChain(record.pairedAccessHash);
        }
        if (record.kind === "access") {
          revokeAccessChain(hash);
          for (const candidate of Object.values(this.state.tokens)) {
            if (candidate.pairedAccessHash === hash) {
              candidate.revoked = true;
            }
          }
        }
        for (const [graceKey, grace] of this.refreshGrace) {
          if (
            grace.newRefreshHash === hash ||
            sha256Hex(grace.payload.access_token) === hash ||
            grace.previousAccessHash === hash ||
            (record.kind === "refresh" && grace.clientId === record.clientId && grace.newRefreshHash === hash)
          ) {
            if (grace.previousAccessHash) {
              revokeAccessChain(grace.previousAccessHash);
            }
            this.refreshGrace.delete(graceKey);
          }
        }
        this.persist();
        this.recordEvent("revoked", `${record.clientId} 토큰 폐기됨`, record.resource, record.clientId);
      });
    }
    return new Response(null, { status: 200, headers: { "Cache-Control": "no-store" } });
  }

  verifyBearerToken(
    authHeader: string | null,
    publicBaseUrl: string,
  ): VerifyBearerResult | VerifyBearerFailure {
    const cleanBase = publicBaseUrl.replace(/\/+$/, "");
    const resourceMetadataUrl = `${cleanBase}/.well-known/oauth-protected-resource/mcp`;
    const baseChallenge = `Bearer realm="gemination", resource_metadata="${resourceMetadataUrl}"`;

    if (!authHeader || !authHeader.toLowerCase().startsWith("bearer ")) {
      this.emitAudit("oauth:bearer_rejected", false, "Missing Bearer token", { error: "unauthorized" });
      return {
        ok: false,
        status: 401,
        error: "unauthorized",
        errorDescription: "Missing Bearer token",
        wwwAuthenticate: baseChallenge,
      };
    }

    const token = authHeader.slice(7).trim();
    if (!token) {
      this.emitAudit("oauth:bearer_rejected", false, "Empty Bearer token", { error: "invalid_token" });
      return {
        ok: false,
        status: 401,
        error: "invalid_token",
        errorDescription: "Empty Bearer token",
        wwwAuthenticate: `${baseChallenge}, error="invalid_token"`,
      };
    }

    this.syncState();
    const record = this.state.tokens[sha256Hex(token)];
    if (!record || record.kind !== "access" || record.revoked || record.expiresAt <= Date.now()) {
      this.emitAudit("oauth:bearer_rejected", false, "Access token is invalid, expired, or revoked", {
        clientId: record?.clientId,
        error: "invalid_token",
      });
      return {
        ok: false,
        status: 401,
        error: "invalid_token",
        errorDescription: "Access token is invalid, expired, or revoked",
        wwwAuthenticate: `${baseChallenge}, error="invalid_token"`,
      };
    }

    const expectedMcp = normalizeResourceUri(`${cleanBase}/mcp`);
    const expectedBase = normalizeResourceUri(cleanBase);
    if (record.resource && record.resource !== expectedMcp && record.resource !== expectedBase) {
      this.emitAudit("oauth:bearer_rejected", false, "Access token audience does not match this MCP resource", {
        clientId: record.clientId,
        error: "invalid_token",
      });
      return {
        ok: false,
        status: 401,
        error: "invalid_token",
        errorDescription: "Access token audience does not match this MCP resource",
        wwwAuthenticate: `${baseChallenge}, error="invalid_token"`,
      };
    }

    return {
      ok: true,
      authInfo: {
        token,
        clientId: record.clientId,
        scopes: record.scopes,
        expiresAt: Math.floor(record.expiresAt / 1000),
        resource: record.resource ? new URL(record.resource) : undefined,
      },
    };
  }
}
