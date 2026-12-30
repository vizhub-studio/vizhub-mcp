import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { mkdtemp, rm, readdir, stat, chmod } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CredentialStore, CLIENT_ID } from "../dist/credentials.js";
import { login, logout, currentCredential, oauthFetch } from "../dist/oauth.js";

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "vizhub-login-"));
  const records = { exchanges: [], revocations: [], headers: [], deny: false, badIssuer: false };
  let issuer;
  let expected;
  const server = createServer(async (req, res) => {
    const reply = (data, status = 200) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.url === "/.well-known/oauth-protected-resource/api/mcp") {
      reply({ resource: issuer + "/api/mcp", authorization_servers: [issuer] });
    } else if (req.url === "/.well-known/oauth-authorization-server") {
      reply({ issuer: records.badIssuer ? "https://different.invalid" : issuer,
        authorization_endpoint: issuer + "/oauth/authorize", token_endpoint: issuer + "/oauth/token",
        revocation_endpoint: issuer + "/oauth/revoke", code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"] });
    } else if (req.url === "/oauth/token") {
      let body = "";
      for await (const part of req) body += part;
      const p = new URLSearchParams(body);
      records.exchanges.push(p.get("grant_type"));
      assert.equal(p.get("client_id"), CLIENT_ID);
      assert.equal(p.get("resource"), issuer + "/api/mcp");
      if (p.get("grant_type") === "authorization_code") {
        assert.equal(p.get("redirect_uri"), expected.redirect);
        assert.equal(p.get("code"), "fixture-code");
        assert.equal(createHash("sha256").update(p.get("code_verifier")).digest("base64url"), expected.challenge);
      } else assert.equal(p.get("refresh_token"), "fixture-refresh");
      const refresh = p.get("grant_type") === "refresh_token";
      reply({ access_token: refresh ? "new-access" : "fixture-access",
        refresh_token: refresh ? "new-refresh" : "fixture-refresh",
        token_type: "Bearer", expires_in: 3600, scope: "projects:read projects:write" });
    } else if (req.url === "/api/mcp") {
      records.headers.push(req.headers.authorization);
      reply({ result: "ok" });
    } else if (req.url === "/oauth/revoke") {
      let body = "";
      for await (const part of req) body += part;
      records.revocations.push(new URLSearchParams(body).get("token"));
      reply({}, records.deny ? 503 : 200);
    } else { reply({}, 404); }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  issuer = "http://127.0.0.1:" + server.address().port;
  const store = new CredentialStore(issuer, dir);
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  async function launch(url, decline = false) {
    expected = { redirect: url.searchParams.get("redirect_uri"), challenge: url.searchParams.get("code_challenge") };
    assert.equal(url.origin, issuer);
    assert.equal(url.searchParams.get("client_id"), CLIENT_ID);
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
    assert.match(expected.redirect, /^http:\/\/127\.0\.0\.1:\d+\/oauth\/callback$/);
    const callback = new URL(expected.redirect);
    callback.searchParams.set("state", url.searchParams.get("state"));
    callback.searchParams.set("iss", issuer);
    if (decline) callback.searchParams.set("error", "access_denied");
    else callback.searchParams.set("code", "fixture-code");
    const wrong = new URL(callback);
    wrong.searchParams.set("state", "incorrect");
    assert.equal((await fetch(wrong)).status, 400);
    assert.equal((await fetch(callback)).status, decline ? 400 : 200);
  }
  return { store, dir, issuer, records, launch };
}

test("browser login, separate process-style store, serialized refresh, resource binding and revoke", { skip: process.platform === "win32" }, async t => {
  const f = await fixture(t);
  await login(f.store, f.launch);
  assert.equal((await f.store.read()).accessToken, "fixture-access");
  const file = (await readdir(f.dir)).find(name => name.endsWith(".json"));
  assert.equal((await stat(join(f.dir, file))).mode & 0o777, 0o600);
  const second = new CredentialStore(f.issuer, f.dir);
  assert.equal((await currentCredential(second)).accessToken, "fixture-access");
  await f.store.write({ ...await f.store.read(), expiresAt: Date.now() - 1 });
  const [a, b] = await Promise.all([currentCredential(f.store), currentCredential(second)]);
  assert.equal(a.accessToken, "new-access");
  assert.equal(b.accessToken, "new-access");
  assert.deepEqual(f.records.exchanges, ["authorization_code", "refresh_token"]);
  await oauthFetch(second)(f.issuer + "/api/mcp");
  assert.deepEqual(f.records.headers, ["Bearer new-access"]);
  await assert.rejects(oauthFetch(second)(f.issuer + "/api/v1/projects"), /outside the MCP resource/);
  assert.equal(await logout(second), true);
  assert.deepEqual(f.records.revocations, ["new-refresh"]);
  assert.equal(await f.store.read(), null);
  await assert.rejects(currentCredential(f.store), /Not signed in/);
});

test("declined or mismatched issuer does not persist credentials; failed revoke clears locally", { skip: process.platform === "win32" }, async t => {
  const f = await fixture(t);
  f.records.badIssuer = true;
  await assert.rejects(login(f.store, f.launch), /metadata/);
  f.records.badIssuer = false;
  await assert.rejects(login(f.store, url => f.launch(url, true)), /declined/);
  assert.equal(await f.store.read(), null);
  await login(f.store, f.launch);
  f.records.deny = true;
  assert.equal(await logout(f.store), false);
  assert.equal(await f.store.read(), null);
});

test("insecure credential directory is refused", { skip: process.platform === "win32" }, async t => {
  const f = await fixture(t);
  await chmod(f.dir, 0o755);
  await assert.rejects(f.store.read(), /not private/);
});
