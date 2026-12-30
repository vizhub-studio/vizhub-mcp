#!/usr/bin/env node
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { createBridgeServer, createUploader, createDownloader } from "./bridge.js";
import { loadBaseUrl, loadConfig, loadWorkspaceConfig } from "./config.js";
import { AuthError, CredentialStore } from "./credentials.js";
import { currentCredential, login, logout, oauthFetch } from "./oauth.js";

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const explicitKey = process.env.VIZHUB_API_TOKEN !== undefined;
  if (command !== undefined) {
    if (rest.length || !["login", "status", "logout"].includes(command)) {
      throw new AuthError("Usage: vizhub-mcp-server [login|status|logout]");
    }
    const issuer = loadBaseUrl().origin;
    if (explicitKey) {
      if (command === "status") {
        console.log("Explicit API-key mode for " + issuer + " (credential not verified).");
        return;
      }
      throw new AuthError("Unset VIZHUB_API_TOKEN before managing a browser login; the bridge will not switch credentials automatically.");
    }
    const store = new CredentialStore(issuer);
    if (command === "login") {
      console.error("Opening VizHub sign-in in your browser...");
      await login(store);
      console.log("Signed in to " + issuer + ".");
    } else if (command === "status") {
      const saved = await store.read();
      console.log(saved ? "Saved OAuth login for " + issuer + (saved.expiresAt > Date.now() ? " (not remotely verified)." : " (refresh required).") : "Not signed in to " + issuer + ".");
    } else {
      if (await logout(store)) console.log("Signed out of " + issuer + ".");
      else { console.error("Local login removed. Remote revocation could not be confirmed."); process.exitCode = 1; }
    }
    return;
  }
  const keyConfig = explicitKey ? loadConfig() : null;
  const config = keyConfig ?? loadWorkspaceConfig();
  const remote = new Client({ name: "vizhub-local-bridge-upstream", version: "0.1.0" });
  let authenticatedFetch: typeof fetch | undefined;
  if (!keyConfig) {
    const store = new CredentialStore(config.baseUrl.origin);
    await currentCredential(store);
    authenticatedFetch = oauthFetch(store);
  }
  const transport = new StreamableHTTPClientTransport(config.mcpUrl, {
    requestInit: {
      headers: {
        ...(keyConfig ? { Authorization: "Bearer " + keyConfig.apiToken } : {}),
        "X-VizHub-Project-ID": config.projectId,
      },
      redirect: "error",
    },
    ...(authenticatedFetch ? { fetch: authenticatedFetch } : {}),
  });
  await remote.connect(transport);
  // The existing REST byte endpoints accept API keys, not customer MCP OAuth
  // credentials. Until the project-scoped transfer follow-up lands, do not
  // advertise these tools or call those endpoints with the OAuth token.
  const unavailable = async () => { throw new AuthError("Use explicit API-key mode for direct local file transfer."); };
  const server = createBridgeServer(remote,
    keyConfig ? createUploader(keyConfig) : unavailable,
    keyConfig ? createDownloader(keyConfig) : unavailable,
    Boolean(keyConfig));
  await server.connect(new StdioServerTransport());
  const close = async () => {
    await server.close().catch(() => undefined);
    await remote.close().catch(() => undefined);
  };
  process.once("SIGINT", () => { void close().finally(() => process.exit(0)); });
  process.once("SIGTERM", () => { void close().finally(() => process.exit(0)); });
}

main().catch(error => {
  // Do not print raw SDK/network errors, which may contain URL/token details.
  console.error(error instanceof AuthError ? error.message :
    "VizHub local MCP failed. Check login or API token, project ID and VizHub reachability.");
  process.exitCode = 1;
});
