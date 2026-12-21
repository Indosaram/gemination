import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { OAuthServer } from "../src/oauth.ts";

let configDir: string;
let oauth: OAuthServer;
let prevPinEnv: string | undefined;
const extraTempDirs: string[] = [];
const BASE_URL = "https://gemination-test.trycloudflare.com";
const TEST_PIN = "2345-ABCD-EFGH";

function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier, "utf8").digest("base64url");
}

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), "gemination-oauth-test-"));
  prevPinEnv = process.env.GEMINATION_PIN;
  process.env.GEMINATION_PIN = TEST_PIN;
  const cfg = defaultConfig();
  cfg.roots = [configDir];
  oauth = new OAuthServer(configDir, cfg);
});

afterEach(() => {
  if (prevPinEnv === undefined) delete process.env.GEMINATION_PIN;
  else process.env.GEMINATION_PIN = prevPinEnv;
  rmSync(configDir, { recursive: true, force: true });
  while (extraTempDirs.length > 0) {
    rmSync(extraTempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("OAuthServer metadata and registration", () => {
  test("advertises RFC 9728 and RFC 8414 metadata", () => {
    const pr = oauth.getProtectedResourceMetadata(BASE_URL);
    expect(pr.resource).toBe(`${BASE_URL}/mcp`);
    expect(pr.authorization_servers).toEqual([BASE_URL]);

    const asMeta = oauth.getAuthorizationServerMetadata(BASE_URL);
    expect(asMeta.issuer).toBe(BASE_URL);
    expect(asMeta.authorization_endpoint).toBe(`${BASE_URL}/oauth/authorize`);
    expect(asMeta.token_endpoint).toBe(`${BASE_URL}/oauth/token`);
    expect(asMeta.registration_endpoint).toBe(`${BASE_URL}/oauth/register`);
    expect(asMeta.code_challenge_methods_supported).toEqual(["S256"]);
  });

  test("DCR accepts up to 32 Google redirect URIs and rejects untrusted hosts", async () => {
    const twelveUris = Array.from({ length: 12 }, (_, i) =>
      i % 2 === 0
        ? `https://oauth-redirect.googleusercontent.com/r/app-${i}`
        : `https://oauth-redirect-sandbox.googleusercontent.com/r/app-${i}`,
    );
    const okRes = await oauth.handleRegister(
      new Request(`${BASE_URL}/oauth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_name: "Gemini Web",
          redirect_uris: twelveUris,
        }),
      }),
    );
    expect(okRes.status).toBe(201);
    const okBody = (await okRes.json()) as { client_id: string; redirect_uris: string[] };
    expect(okBody.client_id.startsWith("gem_")).toBe(true);
    expect(okBody.redirect_uris.length).toBe(12);

    const badRes = await oauth.handleRegister(
      new Request(`${BASE_URL}/oauth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          redirect_uris: ["https://evil.example.com/callback"],
        }),
      }),
    );
    expect(badRes.status).toBe(400);

    const fragRes = await oauth.handleRegister(
      new Request(`${BASE_URL}/oauth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          redirect_uris: ["https://oauth-redirect.googleusercontent.com/r/app#frag"],
        }),
      }),
    );
    expect(fragRes.status).toBe(400);
  });

  test("DCR accepts Gemini Web 6-URI payload including oauth-redirect-test with client_secret_post", async () => {
    const geminiUris = [
      "https://oauth-redirect-sandbox.googleusercontent.com/r/user_bound_custom-mcp-test",
      "https://oauth-redirect-test.googleusercontent.com/r/user_bound_custom-mcp-test",
      "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-test",
      "https://oauth-redirect-sandbox.googleusercontent.com/a/user_bound_custom-mcp-test",
      "https://oauth-redirect-test.googleusercontent.com/a/user_bound_custom-mcp-test",
      "https://oauth-redirect.googleusercontent.com/a/user_bound_custom-mcp-test",
    ];
    const res = await oauth.handleRegister(
      new Request(`${BASE_URL}/oauth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_name: "Google",
          redirect_uris: geminiUris,
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "client_secret_post",
        }),
      }),
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      client_id: string;
      client_secret?: string;
      redirect_uris: string[];
      token_endpoint_auth_method: string;
    };
    expect(body.client_id.startsWith("gem_")).toBe(true);
    expect(body.client_secret?.startsWith("gsec_")).toBe(true);
    expect(body.token_endpoint_auth_method).toBe("client_secret_post");
    expect(body.redirect_uris).toEqual(geminiUris);
  });

  test("enforces global PIN rate limit across spoofed proxy headers and consumes one-time PIN", async () => {
    delete process.env.GEMINATION_PIN;
    const cfg = defaultConfig();
    cfg.roots = [configDir];
    const pinTestDir = mkdtempSync(join(tmpdir(), "gemination-pin-test-"));
    extraTempDirs.push(pinTestDir);
    const localOauth = new OAuthServer(pinTestDir, cfg);
    const issuedPin = localOauth.resetPin();

    const redirectUri = "https://oauth-redirect.googleusercontent.com/r/pin-test";
    const regRes = await localOauth.handleRegister(
      new Request(`${BASE_URL}/oauth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ redirect_uris: [redirectUri] }),
      }),
    );
    const { client_id: clientId } = (await regRes.json()) as { client_id: string };
    const challenge = pkceChallenge("verifier_abcdefghijklmnopqrstuvwxyz_0123456789");

    // Approve once with issuedPin -> one-time consumption must invalidate reusing issuedPin
    const okApprove = await localOauth.handleAuthorizePost(
      new Request(`${BASE_URL}/oauth/authorize`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          response_type: "code",
          client_id: clientId,
          redirect_uri: redirectUri,
          code_challenge: challenge,
          code_challenge_method: "S256",
          pin: issuedPin,
          decision: "approve",
        }).toString(),
      }),
      BASE_URL,
    );
    expect(okApprove.status).toBe(302);

    // Reusing the same PIN must fail (401), even when rotating spoofed IP headers 5 times -> 6th hits 429
    for (let i = 0; i < 6; i += 1) {
      const attempt = await localOauth.handleAuthorizePost(
        new Request(`${BASE_URL}/oauth/authorize`, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            "Cf-Connecting-IP": `203.0.113.${i + 1}`,
            "X-Forwarded-For": `198.51.100.${i + 1}`,
          },
          body: new URLSearchParams({
            response_type: "code",
            client_id: clientId,
            redirect_uri: redirectUri,
            code_challenge: challenge,
            code_challenge_method: "S256",
            pin: issuedPin,
            decision: "approve",
          }).toString(),
        }),
        BASE_URL,
      );
      expect(attempt.status).toBe(i < 5 ? 401 : 429);
    }
  });
});

describe("OAuthServer authorization, PKCE, RFC 8707, and revocation", () => {
  test("records explicit denial and expires an unanswered consent as cancelled only once", async () => {
    const getUrl = new URL(`${BASE_URL}/oauth/authorize`);
    getUrl.search = new URLSearchParams({
      response_type: "code",
      client_id: oauth.getStaticClientId()!,
      redirect_uri: "https://vertexaisearch.cloud.google.com/oauth-redirect",
      state: "deny-test",
    }).toString();
    const context = { publicBaseUrl: BASE_URL, pinIssued: true };
    const otherEndpoint = { publicBaseUrl: "https://other.example", pinIssued: false };
    const now = new Date("2026-01-01T00:00:00Z");
    setSystemTime(now);
    try {
      expect(oauth.handleAuthorizeGet(getUrl, BASE_URL).status).toBe(200);
      expect(oauth.getSummary(context)).toMatchObject({ connectionState: "approval_pending", pendingConsentCount: 1 });
      const denyBody = new URLSearchParams(getUrl.searchParams);
      denyBody.set("decision", "deny");
      const denied = await oauth.handleAuthorizePost(new Request(getUrl, { method: "POST", body: denyBody }), BASE_URL);
      expect(denied.status).toBe(302);
      expect(new URL(denied.headers.get("location")!).searchParams.get("error")).toBe("access_denied");
      expect(oauth.getSummary(context)).toMatchObject({ connectionState: "denied", pendingConsentCount: 0 });

      getUrl.searchParams.set("state", "abandon-test");
      expect(oauth.handleAuthorizeGet(getUrl, BASE_URL).status).toBe(200);
      expect(oauth.handleAuthorizeGet(getUrl, BASE_URL).status).toBe(200);
      expect(oauth.getSummary(context)).toMatchObject({ connectionState: "approval_pending", pendingConsentCount: 1 });
      // A consent for this endpoint does not show up on another public endpoint.
      expect(oauth.getSummary(otherEndpoint)).toMatchObject({ connectionState: "disconnected", pendingConsentCount: 0 });
      setSystemTime(new Date(now.getTime() + 5 * 60 * 1000 + 1));
      expect(oauth.getSummary(context)).toMatchObject({ connectionState: "cancelled", pendingConsentCount: 0 });
      expect(oauth.getSummary(otherEndpoint)).toMatchObject({ connectionState: "disconnected", pendingConsentCount: 0 });
      expect(oauth.getRecentEvents().filter(({ kind }) => kind === "denied" || kind === "cancelled").map(({ kind }) => kind))
        .toEqual(["cancelled", "denied"]);
    } finally {
      setSystemTime();
    }
  });

  test("shows a new PIN as waiting when a consent expired unseen before it was issued", () => {
    const getUrl = new URL(`${BASE_URL}/oauth/authorize`);
    getUrl.search = new URLSearchParams({
      response_type: "code",
      client_id: oauth.getStaticClientId()!,
      redirect_uri: "https://vertexaisearch.cloud.google.com/oauth-redirect",
      state: "expire-before-pin-test",
    }).toString();
    const context = { publicBaseUrl: BASE_URL, pinIssued: true };
    const now = new Date("2026-01-01T00:00:00Z");
    setSystemTime(now);
    try {
      expect(oauth.handleAuthorizeGet(getUrl, BASE_URL).status).toBe(200);
      // Nothing reads the status while the consent expires; the owner then issues a new PIN.
      setSystemTime(new Date(now.getTime() + 5 * 60 * 1000 + 1));
      oauth.resetPin();

      expect(oauth.getSummary(context)).toMatchObject({ connectionState: "approval_pending", pendingConsentCount: 0 });
      expect(oauth.getRecentEvents().map(({ kind }) => kind).slice(0, 2)).toEqual(["pin_rotated", "cancelled"]);
    } finally {
      setSystemTime();
    }
  });

  test("keeps an endpoint's denial after other endpoints fill the event history", async () => {
    const consent = new URLSearchParams({
      response_type: "code",
      client_id: oauth.getStaticClientId()!,
      redirect_uri: "https://vertexaisearch.cloud.google.com/oauth-redirect",
      state: "deny-history-test",
      decision: "deny",
    });
    const deny = (baseUrl: string) =>
      oauth.handleAuthorizePost(new Request(`${baseUrl}/oauth/authorize`, { method: "POST", body: consent }), baseUrl);
    expect((await deny(BASE_URL)).status).toBe(302);
    for (let i = 0; i < 30; i += 1) expect((await deny("https://other.example")).status).toBe(302);
    expect(oauth.getRecentEvents().some(({ resource }) => resource?.startsWith(BASE_URL))).toBe(false);
    expect(oauth.getSummary({ publicBaseUrl: BASE_URL, pinIssued: true })).toMatchObject({ connectionState: "denied" });
  });

  test("long state (>4KB), PKCE S256, single-use code, refresh rotation, and revoke", async () => {
    const redirectUri = "https://oauth-redirect.googleusercontent.com/r/gemination-check";
    const regRes = await oauth.handleRegister(
      new Request(`${BASE_URL}/oauth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ redirect_uris: [redirectUri] }),
      }),
    );
    const reg = (await regRes.json()) as { client_id: string };

    const longState = "s".repeat(4096);
    const verifier = "verifier_abcdefghijklmnopqrstuvwxyz_0123456789";
    const challenge = pkceChallenge(verifier);

    const getUrl = new URL(`${BASE_URL}/oauth/authorize`);
    getUrl.searchParams.set("response_type", "code");
    getUrl.searchParams.set("client_id", reg.client_id);
    getUrl.searchParams.set("redirect_uri", redirectUri);
    getUrl.searchParams.set("state", longState);
    getUrl.searchParams.set("code_challenge", challenge);
    getUrl.searchParams.set("code_challenge_method", "S256");
    getUrl.searchParams.set("resource", `${BASE_URL}/mcp`);

    const getRes = oauth.handleAuthorizeGet(getUrl, BASE_URL);
    expect(getRes.status).toBe(200);
    const csp = getRes.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("form-action 'self' https://oauth-redirect.googleusercontent.com https:");
    const html = await getRes.text();
    expect(html).toContain("Authorize Local PC Access");

    const postBody = new URLSearchParams({
      response_type: "code",
      client_id: reg.client_id,
      redirect_uri: redirectUri,
      state: longState,
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: `${BASE_URL}/mcp`,
      pin: TEST_PIN,
      decision: "approve",
    });

    const postRes = await oauth.handleAuthorizePost(
      new Request(`${BASE_URL}/oauth/authorize`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: postBody.toString(),
      }),
      BASE_URL,
    );
    expect(postRes.status).toBe(302);
    const location = new URL(postRes.headers.get("location")!);
    expect(location.searchParams.get("state")).toBe(longState);
    const code = location.searchParams.get("code")!;
    expect(code.length).toBeGreaterThan(20);
    expect(oauth.getSummary({ publicBaseUrl: BASE_URL })).toMatchObject({
      connectionState: "approval_pending",
      pendingConsentCount: 0,
      pendingTokenExchange: true,
    });

    // Wrong PKCE verifier fails and consumes the single-use code.
    const badTokenRes = await oauth.handleToken(
      new Request(`${BASE_URL}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: redirectUri,
          client_id: reg.client_id,
          code_verifier: "wrong_verifier",
        }).toString(),
      }),
      BASE_URL,
    );
    expect(badTokenRes.status).toBe(400);

    // Approve a fresh code and exchange cleanly.
    const postRes2 = await oauth.handleAuthorizePost(
      new Request(`${BASE_URL}/oauth/authorize`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: postBody.toString(),
      }),
      BASE_URL,
    );
    const code2 = new URL(postRes2.headers.get("location")!).searchParams.get("code")!;

    const tokenRes = await oauth.handleToken(
      new Request(`${BASE_URL}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: code2,
          redirect_uri: redirectUri,
          client_id: reg.client_id,
          code_verifier: verifier,
          resource: `${BASE_URL}/mcp`,
        }).toString(),
      }),
      BASE_URL,
    );
    expect(tokenRes.status).toBe(200);
    const tokens = (await tokenRes.json()) as { access_token: string; refresh_token: string };

    // Replay of code2 must fail.
    const replayRes = await oauth.handleToken(
      new Request(`${BASE_URL}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: code2,
          redirect_uri: redirectUri,
          client_id: reg.client_id,
          code_verifier: verifier,
        }).toString(),
      }),
      BASE_URL,
    );
    expect(replayRes.status).toBe(400);

    // Bearer verification succeeds for matching resource, fails for wrong resource.
    expect(oauth.verifyBearerToken(`Bearer ${tokens.access_token}`, BASE_URL).ok).toBe(true);
    expect(oauth.verifyBearerToken(`Bearer ${tokens.access_token}`, "https://other.example").ok).toBe(false);
    expect(oauth.getSummary({ publicBaseUrl: BASE_URL })).toMatchObject({
      connectionState: "token_issued",
      pendingTokenExchange: false,
      lastSuccessfulMcpRequest: null,
    });
    expect(oauth.getSummary({ publicBaseUrl: "https://other.example" }).connectionState).toBe("disconnected");

    // Refresh token rotation rotates the refresh token and keeps the old access
    // token valid for a brief grace window so concurrent in-flight MCP calls succeed.
    const refreshRes = await oauth.handleToken(
      new Request(`${BASE_URL}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: tokens.refresh_token,
          client_id: reg.client_id,
        }).toString(),
      }),
      BASE_URL,
    );
    expect(refreshRes.status).toBe(200);
    const rotated = (await refreshRes.json()) as { access_token: string; refresh_token: string };
    expect(oauth.verifyBearerToken(`Bearer ${tokens.access_token}`, BASE_URL).ok).toBe(true);
    expect(oauth.verifyBearerToken(`Bearer ${rotated.access_token}`, BASE_URL).ok).toBe(true);

    // Revoke invalidates both the new access token and the grace-window old access token.
    const revokeRes = await oauth.handleRevoke(
      new Request(`${BASE_URL}/oauth/revoke`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: rotated.access_token }).toString(),
      }),
    );
    expect(revokeRes.status).toBe(200);
    expect(oauth.verifyBearerToken(`Bearer ${rotated.access_token}`, BASE_URL).ok).toBe(false);
    expect(oauth.verifyBearerToken(`Bearer ${tokens.access_token}`, BASE_URL).ok).toBe(false);
  });

  test("rate-limits failed PIN attempts with 429 after 5 failures", async () => {
    const redirectUri = "https://vertexaisearch.cloud.google.com/oauth-redirect";
    const staticId = oauth.getStaticClientId()!;
    for (let i = 0; i < 5; i += 1) {
      const res = await oauth.handleAuthorizePost(
        new Request(`${BASE_URL}/oauth/authorize`, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded", "cf-connecting-ip": "1.2.3.4" },
          body: new URLSearchParams({
            response_type: "code",
            client_id: staticId,
            redirect_uri: redirectUri,
            pin: "WRONG-PIN",
            decision: "approve",
          }).toString(),
        }),
        BASE_URL,
      );
      expect(res.status).toBe(401);
    }

    const lockedRes = await oauth.handleAuthorizePost(
      new Request(`${BASE_URL}/oauth/authorize`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", "cf-connecting-ip": "1.2.3.4" },
        body: new URLSearchParams({
          response_type: "code",
          client_id: staticId,
          redirect_uri: redirectUri,
          pin: TEST_PIN,
          decision: "approve",
        }).toString(),
      }),
      BASE_URL,
    );
    expect(lockedRes.status).toBe(429);
  });

  test("accepts the approval code typed with the Korean layout, full-width, lowercase or without dashes", async () => {
    const redirectUri = "https://vertexaisearch.cloud.google.com/oauth-redirect";
    const staticId = oauth.getStaticClientId()!;
    const approve = (pin: string) =>
      oauth.handleAuthorizePost(
        new Request(`${BASE_URL}/oauth/authorize`, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ response_type: "code", client_id: staticId, redirect_uri: redirectUri, pin, decision: "approve" }).toString(),
        }),
        BASE_URL,
      );

    // Seed a deterministic generated-code fixture. Real generated codes rotate after approval.
    const statePath = join(configDir, "state.json");
    const fixture = JSON.parse(readFileSync(statePath, "utf8"));
    delete process.env.GEMINATION_PIN;
    const reload = (generatedPin?: boolean) => {
      writeFileSync(statePath, JSON.stringify({ ...fixture, generatedPin }));
      oauth = new OAuthServer(configDir, defaultConfig());
    };
    // TEST_PIN is 2345-ABCD-EFGH. With the Hangul input source on, the same keys give
    // composed syllables or bare jamo; Shift+E gives the double consonant.
    for (const typed of [
      "2345-뮻ㅇ-ㄷㄹ호",
      "2345-ㅁㅠㅊㅇ-ㄸㄹㅎㅗ",
      "２３４５－ＡＢＣＤ－ＥＦＧＨ",
      " 2345-abcd-efgh ",
      "2345 ABCD EFGH",
      "2345abcdefgh",
    ]) {
      reload(true);
      expect({ typed, status: (await approve(typed)).status }).toEqual({ typed, status: 302 });
    }
    reload(true);
    expect((await approve("2345!ABCD-EFGH")).status).toBe(401);
    expect((await approve("2345-ABCD-EFGH🚀")).status).toBe(401);
    expect((await approve("2345-뮻ㅇ-ㄷㄹ효")).status).toBe(401);
    expect((await approve("2345-ABCD-EFGJ")).status).toBe(401);
    reload();
    expect((await approve("2345abcdefgh")).status).toBe(401);
    expect((await approve(TEST_PIN)).status).toBe(302);
    const generated = oauth.resetPin();
    oauth = new OAuthServer(configDir, defaultConfig());
    expect((await approve(generated.replaceAll("-", ""))).status).toBe(302);
    expect((await approve(generated)).status).toBe(401);
    oauth.resetPin("A!b#- c");
    expect((await approve("abc")).status).toBe(401);
    expect((await approve("A!B#- C")).status).toBe(302);
    process.env.GEMINATION_PIN = TEST_PIN;
    oauth = new OAuthServer(configDir, defaultConfig());
    expect((await approve("2345abcdefgh")).status).toBe(401);
    expect((await approve(TEST_PIN)).status).toBe(302);

    const getUrl = new URL(`${BASE_URL}/oauth/authorize`);
    getUrl.search = new URLSearchParams({ response_type: "code", client_id: staticId, redirect_uri: redirectUri }).toString();
    const html = await oauth.handleAuthorizeGet(getUrl, BASE_URL).text();
    expect(html).toMatch(/<input id="pin" name="pin" type="password"/);
  });

  test("static confidential client authenticates with both Basic and POST body", async () => {
    const creds = oauth.rotateStaticClient();
    const redirectUri = "https://vertexaisearch.cloud.google.com/oauth-redirect";
    const approve = async (): Promise<string> => {
      const res = await oauth.handleAuthorizePost(
        new Request(`${BASE_URL}/oauth/authorize`, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            response_type: "code",
            client_id: creds.clientId,
            redirect_uri: redirectUri,
            pin: TEST_PIN,
            decision: "approve",
          }).toString(),
        }),
        BASE_URL,
      );
      return new URL(res.headers.get("location")!).searchParams.get("code")!;
    };

    const code1 = await approve();
    const basicHeader = Buffer.from(`${creds.clientId}:${creds.clientSecret}`).toString("base64");
    const basicTokenRes = await oauth.handleToken(
      new Request(`${BASE_URL}/oauth/token`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Authorization: `Basic ${basicHeader}`,
        },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: code1,
          redirect_uri: redirectUri,
        }).toString(),
      }),
      BASE_URL,
    );
    expect(basicTokenRes.status).toBe(200);

    const code2 = await approve();
    const postTokenRes = await oauth.handleToken(
      new Request(`${BASE_URL}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: code2,
          redirect_uri: redirectUri,
          client_id: creds.clientId,
          client_secret: creds.clientSecret,
        }).toString(),
      }),
      BASE_URL,
    );
    expect(postTokenRes.status).toBe(200);
  });
});

describe("OAuthServer shared state and DCR active session protection", () => {
  const redirectUri = "https://oauth-redirect.googleusercontent.com/r/dcr-protection";
  const verifier = "verifier_abcdefghijklmnopqrstuvwxyz_0123456789";

  async function registerClient(server: OAuthServer, name: string): Promise<string> {
    const res = await server.handleRegister(
      new Request(`${BASE_URL}/oauth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ client_name: name, redirect_uris: [redirectUri] }),
      }),
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as { client_id: string };
    return body.client_id;
  }

  async function authorizeClient(server: OAuthServer, clientId: string): Promise<string> {
    const res = await server.handleAuthorizePost(
      new Request(`${BASE_URL}/oauth/authorize`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          response_type: "code",
          client_id: clientId,
          redirect_uri: redirectUri,
          code_challenge: pkceChallenge(verifier),
          code_challenge_method: "S256",
          resource: `${BASE_URL}/mcp`,
          pin: TEST_PIN,
          decision: "approve",
        }).toString(),
      }),
      BASE_URL,
    );
    expect(res.status).toBe(302);
    return new URL(res.headers.get("location")!).searchParams.get("code")!;
  }

  function codeExchangeRequest(clientId: string, code: string): Request {
    return new Request(`${BASE_URL}/oauth/token`, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: verifier,
        resource: `${BASE_URL}/mcp`,
      }),
    });
  }

  async function exchangeCode(
    server: OAuthServer,
    clientId: string,
    code: string,
  ): Promise<{ access_token: string; refresh_token: string }> {
    const res = await server.handleToken(codeExchangeRequest(clientId, code), BASE_URL);
    expect(res.status).toBe(200);
    return (await res.json()) as { access_token: string; refresh_token: string };
  }

  function requestRefresh(server: OAuthServer, clientId: string, refreshToken: string): Promise<Response> {
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: clientId,
    });
    return server.handleToken(new Request(`${BASE_URL}/oauth/token`, { method: "POST", body }), BASE_URL);
  }

  test("standalone revocation denies loaded grants and pending codes across later writes", async () => {
    const clientId = await registerClient(oauth, "Owner Gemini");
    const tokens = await exchangeCode(oauth, clientId, await authorizeClient(oauth, clientId));
    const pendingCode = await authorizeClient(oauth, clientId);
    const cfg = { ...defaultConfig(), roots: [configDir] };
    const bearerServer = new OAuthServer(configDir, cfg);
    const refreshServer = new OAuthServer(configDir, cfg);
    const staleWriter = new OAuthServer(configDir, cfg);
    const revoker = new OAuthServer(configDir, cfg);
    const bearer = `Bearer ${tokens.access_token}`;
    expect(bearerServer.verifyBearerToken(bearer, BASE_URL).ok).toBe(true);

    expect(revoker.revokeAllTokens()).toBe(2);

    expect(bearerServer.verifyBearerToken(bearer, BASE_URL)).toMatchObject({ ok: false, error: "invalid_token" });
    const deniedRefresh = await requestRefresh(refreshServer, clientId, tokens.refresh_token);
    expect(deniedRefresh.status).toBe(400);
    expect(await deniedRefresh.json()).toMatchObject({ error: "invalid_grant" });
    const deniedCode = await oauth.handleToken(codeExchangeRequest(clientId, pendingCode), BASE_URL);
    expect(deniedCode.status).toBe(400);
    expect(await deniedCode.json()).toMatchObject({ error: "invalid_grant" });

    const fresh = await exchangeCode(oauth, clientId, await authorizeClient(oauth, clientId));
    await registerClient(staleWriter, "Registered after revocation");
    const reopened = new OAuthServer(configDir, cfg);
    expect(reopened.verifyBearerToken(bearer, BASE_URL)).toMatchObject({ ok: false, error: "invalid_token" });
    expect((await requestRefresh(reopened, clientId, tokens.refresh_token)).status).toBe(400);
    expect(reopened.verifyBearerToken(`Bearer ${fresh.access_token}`, BASE_URL).ok).toBe(true);
    expect((await requestRefresh(reopened, clientId, fresh.refresh_token)).status).toBe(200);
  });

  test("preserves dynamic client with active tokens across >=64 subsequent DCR registrations and refresh", async () => {
    const activeClientId = await registerClient(oauth, "Owner Gemini");
    const code = await authorizeClient(oauth, activeClientId);
    const tokens = await exchangeCode(oauth, activeClientId, code);

    const cfg = defaultConfig();
    cfg.roots = [configDir];
    let current = oauth;
    for (let i = 0; i < 70; i += 1) {
      if (i % 15 === 0) {
        current = new OAuthServer(configDir, cfg);
      }
      await registerClient(current, `Idle-${i}`);
    }

    const dynamicClients = current.listClients().filter((c) => !c.isStatic);
    expect(dynamicClients.length).toBeLessThanOrEqual(64);
    expect(dynamicClients.some((c) => c.clientId === activeClientId)).toBe(true);

    const refreshRes = await requestRefresh(current, activeClientId, tokens.refresh_token);
    expect(refreshRes.status).toBe(200);
  });

  test("protects client holding an unexpired unused authorization code from eviction", async () => {
    const cfg = defaultConfig();
    cfg.roots = [configDir];
    let current = oauth;
    for (let i = 0; i < 63; i += 1) {
      if (i % 15 === 0) {
        current = new OAuthServer(configDir, cfg);
      }
      await registerClient(current, `Idle-${i}`);
    }

    const activeServer = new OAuthServer(configDir, cfg);
    const pendingClientId = await registerClient(activeServer, "Pending Exchange");
    const code = await authorizeClient(activeServer, pendingClientId);

    for (let i = 0; i < 5; i += 1) {
      await registerClient(activeServer, `Flood-${i}`);
    }

    const dynamicClients = activeServer.listClients().filter((c) => !c.isStatic);
    expect(dynamicClients.length).toBeLessThanOrEqual(64);
    expect(dynamicClients.some((c) => c.clientId === pendingClientId)).toBe(true);

    const tokens = await exchangeCode(activeServer, pendingClientId, code);
    expect(tokens.access_token.startsWith("gma_")).toBe(true);
  });

  test("returns 503 temporarily_unavailable without evicting when all 64 dynamic slots have active tokens", async () => {
    const cfg = defaultConfig();
    cfg.roots = [configDir];
    const activeIds: string[] = [];
    let current = oauth;
    for (let i = 0; i < 64; i += 1) {
      if (i > 0 && i % 15 === 0) {
        current = new OAuthServer(configDir, cfg);
      }
      const cid = await registerClient(current, `Active-${i}`);
      const code = await authorizeClient(current, cid);
      await exchangeCode(current, cid, code);
      activeIds.push(cid);
    }

    const overflowRes = await current.handleRegister(
      new Request(`${BASE_URL}/oauth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ client_name: "Overflow", redirect_uris: [redirectUri] }),
      }),
    );
    expect(overflowRes.status).toBe(503);
    const overflowBody = (await overflowRes.json()) as { error: string };
    expect(overflowBody.error).toBe("temporarily_unavailable");

    const remainingIds = new Set(current.listClients().filter((c) => !c.isStatic).map((c) => c.clientId));
    expect(remainingIds.size).toBe(64);
    for (const id of activeIds) {
      expect(remainingIds.has(id)).toBe(true);
    }
  });

  test("replays rotated refresh token pair within grace window and emits sanitized audit events", async () => {
    const auditEvents: Array<{ tool: string; ok: boolean; clientId?: string; summary: string; error?: string }> = [];
    oauth.setAuditLogger((entry) => auditEvents.push(entry));

    const clientId = await registerClient(oauth, "Grace Gemini");
    const tokens = await exchangeCode(oauth, clientId, await authorizeClient(oauth, clientId));

    const first = await requestRefresh(oauth, clientId, tokens.refresh_token);
    expect(first.status).toBe(200);
    const rotated = (await first.json()) as { access_token: string; refresh_token: string };

    // Old access token remains valid during the brief rotation grace window.
    expect(oauth.verifyBearerToken(`Bearer ${tokens.access_token}`, BASE_URL).ok).toBe(true);

    // Retry with the same old refresh token within the grace window returns the identical rotated pair.
    const retry = await requestRefresh(oauth, clientId, tokens.refresh_token);
    expect(retry.status).toBe(200);
    const retried = (await retry.json()) as { access_token: string; refresh_token: string };
    expect(retried).toEqual(rotated);

    // Revoking the rotated access token invalidates both the refresh grace entry and the old grace-window access token.
    const revokeRes = await oauth.handleRevoke(
      new Request(`${BASE_URL}/oauth/revoke`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: rotated.access_token }).toString(),
      }),
    );
    expect(revokeRes.status).toBe(200);
    expect(oauth.verifyBearerToken(`Bearer ${tokens.access_token}`, BASE_URL).ok).toBe(false);
    const afterRevoke = await requestRefresh(oauth, clientId, tokens.refresh_token);
    expect(afterRevoke.status).toBe(400);
    expect(await afterRevoke.json()).toMatchObject({ error: "invalid_grant" });

    // Audit trail captures lifecycle + rejection events without leaking raw tokens.
    const tools = auditEvents.map((e) => e.tool);
    expect(tools).toContain("oauth:token_issued");
    expect(tools).toContain("oauth:token_refreshed");
    expect(tools).toContain("oauth:token_refresh_grace");
    expect(tools).toContain("oauth:bearer_rejected");
    expect(tools).toContain("oauth:token_error");
    expect(tools).toContain("oauth:revoked");
    const serialized = JSON.stringify(auditEvents);
    expect(serialized).not.toContain(tokens.access_token);
    expect(serialized).not.toContain(tokens.refresh_token);
    expect(serialized).not.toContain(rotated.access_token);
    expect(serialized).not.toContain(rotated.refresh_token);
  });

  test("shortens previous access token to 60s rotation grace window and expires it afterward", async () => {
    const clientId = await registerClient(oauth, "Access Grace Gemini");
    const tokens = await exchangeCode(oauth, clientId, await authorizeClient(oauth, clientId));

    const refreshTime = Date.now();
    const res = await requestRefresh(oauth, clientId, tokens.refresh_token);
    expect(res.status).toBe(200);
    const rotated = (await res.json()) as { access_token: string; refresh_token: string };

    // Both old (grace) and new access tokens are accepted immediately after refresh.
    expect(oauth.verifyBearerToken(`Bearer ${tokens.access_token}`, BASE_URL).ok).toBe(true);
    expect(oauth.verifyBearerToken(`Bearer ${rotated.access_token}`, BASE_URL).ok).toBe(true);

    // Persisted old access token expiry is shortened to <= refreshTime + 60_000 (not full 1h TTL).
    const statePath = join(configDir, "state.json");
    const persisted = JSON.parse(readFileSync(statePath, "utf8")) as {
      tokens: Record<string, { kind: string; expiresAt: number; revoked: boolean }>;
    };
    const oldAccessRecord = Object.values(persisted.tokens).find(
      (t) => t.kind === "access" && !t.revoked && t.expiresAt <= refreshTime + 65_000,
    );
    expect(oldAccessRecord).toBeDefined();
    expect(oldAccessRecord!.expiresAt).toBeLessThanOrEqual(refreshTime + 65_000);

    // Once the 60s grace window elapses, the old access token is rejected while the new one stays valid.
    const realDateNow = Date.now;
    Date.now = () => refreshTime + 61_000;
    try {
      const oldAfterGrace = oauth.verifyBearerToken(`Bearer ${tokens.access_token}`, BASE_URL);
      expect(oldAfterGrace.ok).toBe(false);
      if (!oldAfterGrace.ok) {
        expect(oldAfterGrace.status).toBe(401);
        expect(oldAfterGrace.error).toBe("invalid_token");
      }
      expect(oauth.verifyBearerToken(`Bearer ${rotated.access_token}`, BASE_URL).ok).toBe(true);
    } finally {
      Date.now = realDateNow;
    }
  });

  test("revokes the previous grace access token after an OAuthServer restart", async () => {
    const cfg = { ...defaultConfig(), roots: [configDir] };
    const runRotation = async (revokedToken: "access" | "refresh") => {
      const clientId = await registerClient(oauth, `Restart Grace ${revokedToken}`);
      const tokens = await exchangeCode(oauth, clientId, await authorizeClient(oauth, clientId));
      const rotatedRes = await requestRefresh(oauth, clientId, tokens.refresh_token);
      expect(rotatedRes.status).toBe(200);
      const rotated = (await rotatedRes.json()) as { access_token: string; refresh_token: string };

      // A new OAuthServer loses the in-memory refreshGrace map but reloads persisted token links.
      const restarted = new OAuthServer(configDir, cfg);
      const token = revokedToken === "access" ? rotated.access_token : rotated.refresh_token;
      const revokeRes = await restarted.handleRevoke(
        new Request(`${BASE_URL}/oauth/revoke`, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ token }).toString(),
        }),
      );
      expect(revokeRes.status).toBe(200);
      expect(restarted.verifyBearerToken(`Bearer ${tokens.access_token}`, BASE_URL).ok).toBe(false);
    };

    await runRotation("access");
    await runRotation("refresh");
  });

  test("revokes every predecessor after repeated refresh rotation", async () => {
    const clientId = await registerClient(oauth, "Repeated Grace Gemini");
    const initial = await exchangeCode(oauth, clientId, await authorizeClient(oauth, clientId));
    const firstResponse = await requestRefresh(oauth, clientId, initial.refresh_token);
    expect(firstResponse.status).toBe(200);
    const first = (await firstResponse.json()) as { access_token: string; refresh_token: string };
    const secondResponse = await requestRefresh(oauth, clientId, first.refresh_token);
    expect(secondResponse.status).toBe(200);
    const second = (await secondResponse.json()) as { access_token: string; refresh_token: string };

    const restarted = new OAuthServer(configDir, { ...defaultConfig(), roots: [configDir] });
    const revokeRes = await restarted.handleRevoke(
      new Request(`${BASE_URL}/oauth/revoke`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: second.refresh_token }).toString(),
      }),
    );
    expect(revokeRes.status).toBe(200);
    expect(restarted.verifyBearerToken(`Bearer ${initial.access_token}`, BASE_URL).ok).toBe(false);
    expect(restarted.verifyBearerToken(`Bearer ${first.access_token}`, BASE_URL).ok).toBe(false);
    expect(restarted.verifyBearerToken(`Bearer ${second.access_token}`, BASE_URL).ok).toBe(false);
  });
});
