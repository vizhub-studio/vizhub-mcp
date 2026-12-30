import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, unlink, rmdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export interface Credentials {
  issuer: string;
  resource: string;
  clientId: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  scope: string;
}
export const CLIENT_ID = "vizhub-mcp-bridge";
export const SCOPES = "projects:read projects:write";

export class AuthError extends Error {}
function missing(error: unknown) {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}
function validate(value: unknown, issuer: string): Credentials {
  const c = value as Credentials;
  if (!c || c.issuer !== issuer || c.resource !== issuer + "/api/mcp" ||
      c.clientId !== CLIENT_ID || typeof c.accessToken !== "string" || !c.accessToken ||
      typeof c.refreshToken !== "string" || !c.refreshToken || !Number.isFinite(c.expiresAt) ||
      typeof c.scope !== "string" || !c.scope.trim() ||
      c.scope.split(/\s+/).some(s => !SCOPES.split(" ").includes(s))) {
    throw new AuthError("Invalid saved VizHub login. Run vizhub-mcp-server logout, then login.");
  }
  return c;
}

// Owner-only local credential storage; intentionally refuse platforms where
// POSIX modes cannot prove privacy, rather than silently falling back to JSON.
export class CredentialStore {
  private readonly path: string;
  private readonly lock: string;
  constructor(readonly issuer: string, readonly directory = join(homedir(), ".vizhub-mcp")) {
    if (process.platform === "win32" || typeof process.getuid !== "function") {
      throw new AuthError("Secure OAuth storage is not available on this platform yet. Use explicit API-key mode.");
    }
    const key = createHash("sha256").update(issuer + "|" + CLIENT_ID + "|/api/mcp").digest("hex");
    this.path = join(directory, key + ".json");
    this.lock = this.path + ".lock";
  }
  private async prepare() {
    await mkdir(this.directory, { mode: 0o700 }).catch(e => {
      if (e?.code !== "EEXIST") throw e;
    });
    const dir = await lstat(this.directory);
    if (!dir.isDirectory() || dir.uid !== process.getuid!() || (dir.mode & 0o077)) {
      throw new AuthError("VizHub login directory is not private. Fix its ownership and permissions.");
    }
  }
  async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    await this.prepare();
    const deadline = Date.now() + 15_000;
    for (;;) {
      try { await mkdir(this.lock, { mode: 0o700 }); break; }
      catch (e) {
        if ((e as NodeJS.ErrnoException)?.code !== "EEXIST") throw e;
        if (Date.now() >= deadline) throw new AuthError("VizHub login is locked. Close other bridge processes and check for a stale lock.");
        await delay(100);
      }
    }
    try { return await fn(); }
    finally { await rmdir(this.lock); }
  }
  async read(): Promise<Credentials | null> {
    await this.prepare();
    let h;
    try { h = await open(this.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (e) { if (missing(e)) return null; throw e; }
    try {
      const st = await h.stat();
      if (!st.isFile() || st.uid !== process.getuid!() || (st.mode & 0o077) || st.size > 64 * 1024 || st.nlink !== 1) {
        throw new AuthError("Saved VizHub login is not private.");
      }
      try { return validate(JSON.parse(await h.readFile("utf8")), this.issuer); }
      catch { throw new AuthError("Invalid saved VizHub login. Run vizhub-mcp-server logout, then login."); }
    } finally { await h.close(); }
  }
  async write(value: Credentials) {
    await this.prepare();
    validate(value, this.issuer);
    const temp = this.path + "." + randomUUID();
    const h = await open(temp, "wx", 0o600);
    try {
      try { await h.writeFile(JSON.stringify(value), "utf8"); await h.sync(); }
      finally { await h.close(); }
      await rename(temp, this.path);
    } finally { await unlink(temp).catch(e => { if (!missing(e)) throw e; }); }
  }
  async clear() {
    await this.prepare();
    await unlink(this.path).catch(e => { if (!missing(e)) throw e; });
  }
}
