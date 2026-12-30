import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import type { AddressInfo } from "node:net";
import { AuthError, CLIENT_ID, SCOPES, CredentialStore, type Credentials } from "./credentials.js";

const callbackPath = "/oauth/callback";
const timeout = 10_000;

async function json(url: string, init?: RequestInit) {
  const response = await fetch(url, {
    ...init, redirect: "error", signal: AbortSignal.timeout(timeout), cache: "no-store",
  });
  if (!response.ok) throw new AuthError("VizHub OAuth request was refused or is unavailable. Check the server or sign in again.");
  const body: unknown = await response.json();
  if (!body || typeof body !== "object") throw new AuthError("Invalid VizHub OAuth response.");
  return body as Record<string, unknown>;
}

async function discover(issuer: string) {
  const resource = issuer + "/api/mcp";
  const rm = await json(issuer + "/.well-known/oauth-protected-resource/api/mcp");
  if (rm.resource !== resource || !Array.isArray(rm.authorization_servers) ||
      !rm.authorization_servers.includes(issuer)) {
    throw new AuthError("VizHub MCP resource or issuer did not match the configured origin.");
  }
  const am = await json(issuer + "/.well-known/oauth-authorization-server");
  if (am.issuer !== issuer || am.authorization_endpoint !== issuer + "/oauth/authorize" ||
      am.token_endpoint !== issuer + "/oauth/token" || am.revocation_endpoint !== issuer + "/oauth/revoke" ||
      !Array.isArray(am.code_challenge_methods_supported) || !am.code_challenge_methods_supported.includes("S256") ||
      !Array.isArray(am.token_endpoint_auth_methods_supported) || !am.token_endpoint_auth_methods_supported.includes("none")) {
    throw new AuthError("VizHub OAuth metadata does not support the expected public client.");
  }
}

async function exchange(issuer: string, fields: Record<string, string>, allowed = SCOPES): Promise<Credentials> {
  const resource = issuer + "/api/mcp";
  const result = await json(issuer + "/oauth/token", {
    method: "POST", body: new URLSearchParams({ ...fields, client_id: CLIENT_ID, resource }),
  });
  if (typeof result.access_token !== "string" || !result.access_token ||
      typeof result.refresh_token !== "string" || !result.refresh_token ||
      typeof result.token_type !== "string" || result.token_type.toLowerCase() !== "bearer" ||
      typeof result.expires_in !== "number" || !Number.isFinite(result.expires_in) || result.expires_in <= 0 ||
      typeof result.scope !== "string" || !result.scope.trim() ||
      result.scope.split(/\s+/).some(s => !allowed.split(/\s+/).includes(s))) {
    throw new AuthError("Unexpected VizHub OAuth token response.");
  }
  return { issuer, resource, clientId: CLIENT_ID, accessToken: result.access_token,
    refreshToken: result.refresh_token, expiresAt: Date.now() + result.expires_in * 1000, scope: result.scope };
}

export function openBrowser(url: URL): Promise<void> {
  // Launch only the validated authorization endpoint; never invoke a shell.
  const program = process.platform === "darwin" ? "open" : "xdg-open";
  return new Promise((resolve, reject) => {
    const child = spawn(program, [url.href], { stdio: "ignore", shell: false });
    child.once("error", () => reject(new AuthError("Could not open your browser. Check the desktop session or use API-key mode.")));
    child.once("exit", code => code === 0 ? resolve() : reject(new AuthError("Could not open your browser.")));
  });
}

export async function login(store: CredentialStore, launch = openBrowser, waitMs = 180_000) {
  return store.exclusive(async () => {
    if (await store.read()) throw new AuthError("A saved VizHub login already exists. Log out before switching accounts.");
    const issuer = store.issuer;
    await discover(issuer);
    const state = randomBytes(32).toString("base64url");
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    let settle!: (code: string) => void;
    let fail!: (error: Error) => void;
    const codePromise = new Promise<string>((resolve, reject) => { settle = resolve; fail = reject; });
    // Cancellation may arrive while the browser launcher is still resolving.
    void codePromise.catch(() => undefined);
    let claimed = false;
    let redirect = "";
    const server = createServer((req, res) => {
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.setHeader("Referrer-Policy", "no-referrer");
      let url: URL;
      try { url = new URL(req.url ?? "", redirect); }
      catch { res.writeHead(400).end("Invalid callback."); return; }
      if (req.method !== "GET" || req.headers.host !== new URL(redirect).host ||
          url.origin !== new URL(redirect).origin || url.pathname !== callbackPath ||
          ["code", "state", "error", "iss"].some(k => url.searchParams.getAll(k).length > 1) ||
          url.searchParams.get("state") !== state || url.searchParams.get("iss") !== issuer || claimed) {
        res.writeHead(400).end("Invalid or expired callback."); return;
      }
      const code = url.searchParams.get("code");
      if (!code || url.searchParams.has("error")) {
        claimed = true;
        res.writeHead(400).end("Sign-in was declined or unavailable. Return to your terminal.");
        fail(new AuthError("VizHub login was declined or unavailable."));
        return;
      }
      claimed = true;
      res.end("Authorization received. Return to your terminal to check sign-in.");
      settle(code);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    redirect = "http://127.0.0.1:" + (server.address() as AddressInfo).port + callbackPath;
    const url = new URL(issuer + "/oauth/authorize");
    url.search = new URLSearchParams({
      client_id: CLIENT_ID, redirect_uri: redirect, response_type: "code",
      code_challenge: challenge, code_challenge_method: "S256", state,
      resource: issuer + "/api/mcp", scope: SCOPES,
    }).toString();
    const cancel = () => fail(new AuthError("VizHub login cancelled."));
    process.once("SIGINT", cancel);
    process.once("SIGTERM", cancel);
    const timer = setTimeout(() => fail(new AuthError("VizHub login timed out.")), waitMs);
    try {
      // Browser launch failure settles the same bounded operation.
      void Promise.resolve().then(() => launch(url)).catch(fail);
      const code = await codePromise;
      const credentials = await exchange(issuer, {
        grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: redirect,
      });
      await store.write(credentials);
    } finally {
      clearTimeout(timer);
      process.off("SIGINT", cancel);
      process.off("SIGTERM", cancel);
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
}

export async function currentCredential(store: CredentialStore) {
  // Hold the cross-process lock across the refresh and atomic replacement. Read
  // the latest disk value inside that lock, including on an already-running Pi.
  return store.exclusive(async () => {
    const current = await store.read();
    if (!current) throw new AuthError("Not signed in. Run vizhub-mcp-server login.");
    if (current.expiresAt > Date.now() + 30_000) return current;
    await discover(store.issuer);
    // Never replay a refresh token after an ambiguous remote outcome; a
    // subsequent invalid-grant requires explicit login recovery.
    try {
      const credentials = await exchange(store.issuer, {
        grant_type: "refresh_token", refresh_token: current.refreshToken,
      }, current.scope);
      await store.write(credentials);
      return credentials;
    } catch {
      await store.clear();
      throw new AuthError("VizHub refresh failed. Sign in again; the previous token will not be retried.");
    }
  });
}

export function oauthFetch(store: CredentialStore): typeof fetch {
  return async (input, init) => {
    const target = new URL(input instanceof Request ? input.url : String(input));
    if (target.href !== store.issuer + "/api/mcp") throw new AuthError("Refusing to send VizHub credentials outside the MCP resource.");
    const credential = await currentCredential(store);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    headers.set("Authorization", "Bearer " + credential.accessToken);
    const response = await fetch(input, { ...init, headers, redirect: "error" });
    // Do not replay a write after a refusal. Re-auth is explicit.
    if (response.status === 401) {
      await response.body?.cancel();
      throw new AuthError("VizHub authorization was refused. Check your login or log out and sign in again.");
    }
    return response;
  };
}

export async function logout(store: CredentialStore): Promise<boolean> {
  return store.exclusive(async () => {
    try {
      const current = await store.read();
      if (!current) return true;
      const response = await fetch(store.issuer + "/oauth/revoke", {
        method: "POST", body: new URLSearchParams({
          client_id: CLIENT_ID, token: current.refreshToken, token_type_hint: "refresh_token",
        }), redirect: "error", signal: AbortSignal.timeout(timeout),
      });
      return response.ok;
    } catch { return false; }
    finally { await store.clear(); }
  });
}
