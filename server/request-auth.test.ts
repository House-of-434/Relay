import type { IncomingMessage } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  clearSessionCookie,
  clientBotPatchViolation,
  clientGroupPatchViolation,
  isAllowedOrigin,
  isLoopbackHost,
  isProxied,
  isSameOrigin,
  provesSameOrigin,
  parseCookies,
  requestOrigin,
  requestSource,
  requiredScope,
  resolveLoopbackTrust,
  resolveRequestAuth,
  sanitizeSource,
  serializeSessionCookie,
  sessionCookieName,
} from "./request-auth.ts";
import { SESSION_TTL_MS, SessionRegistry } from "./sessions.ts";

function request(headers: Record<string, string>, method = "GET"): IncomingMessage {
  // SAFETY: the resolver reads only headers and method; a bare object is the whole contract here
  return { headers, method } as unknown as IncomingMessage;
}

describe("loopback rules (moved from the server entry, behaviour unchanged)", () => {
  it("accepts localhost, 127.x and ::1 with or without a port", () => {
    for (const host of ["localhost", "localhost:8799", "127.0.0.1", "127.9.9.9:80", "[::1]", "[::1]:8799", "LOCALHOST"]) {
      expect(isLoopbackHost(host), host).toBe(true);
    }
    for (const host of ["", "example.com", "127.0.0.1:x", "[::1]x", "100.64.0.1:8799", "localhost.evil.com", "[fe80::1]"]) {
      expect(isLoopbackHost(host), host).toBe(false);
    }
  });
  it("allows absent origins and loopback origins only", () => {
    expect(isAllowedOrigin(undefined)).toBe(true);
    expect(isAllowedOrigin("http://127.0.0.1:8799")).toBe(true);
    expect(isAllowedOrigin("https://localhost")).toBe(true);
    expect(isAllowedOrigin("https://evil.example")).toBe(false);
    expect(isAllowedOrigin("ftp://localhost")).toBe(false);
    expect(isAllowedOrigin("not a url")).toBe(false);
  });
});

describe("origin and cookies", () => {
  it("derives the request origin from Host and the proxy's scheme", () => {
    expect(requestOrigin(request({ host: "bots.example.com" }))).toBe("http://bots.example.com");
    expect(requestOrigin(request({ host: "Bots.Example.com", "x-forwarded-proto": "https" }))).toBe("https://bots.example.com");
    expect(requestOrigin(request({ host: "a:8799", "x-forwarded-proto": "https, http" }))).toBe("https://a:8799");
    expect(requestOrigin(request({}))).toBeNull();
  });
  it("treats absent or matching Origin as same-origin, anything else as foreign", () => {
    expect(isSameOrigin(request({ host: "a.example" }))).toBe(true);
    expect(isSameOrigin(request({ host: "a.example", origin: "http://a.example" }))).toBe(true);
    expect(isSameOrigin(request({ host: "a.example", "x-forwarded-proto": "https", origin: "https://a.example" }))).toBe(true);
    expect(isSameOrigin(request({ host: "a.example", origin: "https://evil.example" }))).toBe(false);
  });
  it("parses cookies and names the session cookie per port and environment", () => {
    expect(parseCookies("a=1; relay_session_8799_abc=tok; b = 2")).toEqual(new Map([["a", "1"], ["relay_session_8799_abc", "tok"], ["b", "2"]]));
    expect(parseCookies(undefined).size).toBe(0);
    expect(sessionCookieName(8799, "3f2a-uuid-like-id")).toBe("relay_session_8799_3f2auuidlike");
    expect(serializeSessionCookie("c", "t", { secure: true, maxAgeSeconds: 60 })).toBe("c=t; Path=/; HttpOnly; SameSite=Lax; Max-Age=60; Secure");
    expect(serializeSessionCookie("c", "t", { secure: false, maxAgeSeconds: 60 })).not.toContain("Secure");
    expect(clearSessionCookie("c")).toContain("Max-Age=0");
  });
});

describe("request source for the lockout", () => {
  const withPeer = (peer: string, headers: Record<string, string>) =>
    // SAFETY: only headers and the socket peer are read
    ({ headers, method: "POST", socket: { remoteAddress: peer } }) as unknown as IncomingMessage;
  it("takes the LAST forwarded hop, only from a proxy on this machine, and sanitises it", () => {
    // the last hop is the one our own proxy wrote; earlier hops are client-supplied
    expect(requestSource(withPeer("127.0.0.1", { "x-forwarded-for": "1.2.3.4, 203.0.113.9" }))).toBe("203.0.113.9");
    expect(requestSource(withPeer("::ffff:127.0.0.1", { "x-forwarded-for": "203.0.113.9" }))).toBe("203.0.113.9");
    expect(requestSource(withPeer("127.0.0.1", {}))).toBe("127.0.0.1");
    expect(requestSource(withPeer("100.64.0.7", { "x-forwarded-for": "1.1.1.1" }))).toBe("100.64.0.7");
    expect(requestSource(withPeer("127.0.0.1", { "x-forwarded-for": "evil\n\u0007 <script>" + "x".repeat(200) }))).toMatch(/^[\w.:%[\]-]{1,64}$/);
    expect(sanitizeSource("")).toBe("unknown");
  });
});

describe("scopes", () => {
  it("keeps full backups, credentials and replacement behind admin scope", () => {
    for (const path of ["status", "export", "upload", "preview", "restore", "client-state", "download/123"]) {
      for (const method of ["GET", "POST", "DELETE"]) expect(requiredScope(method, `/api/workspace-backup/${path}`)).toBe("admin");
    }
  });
  it("is default deny: chat, approvals, rooms, attachments, routines and own session are client; everything else admin", () => {
    for (const [method, path] of [
      ["POST", "/api/bots/x/messages"], ["POST", "/api/bots/x/respond"], ["POST", "/api/threads/t/respond"],
      ["POST", "/api/bots/x/compact"],
      ["PATCH", "/api/bots/x/cards/m"], ["POST", "/api/groups/g/messages"], ["PATCH", "/api/groups/g"],
      ["PATCH", "/api/bots/x"], ["PATCH", "/api/bots/x/profile"], ["POST", "/api/attachments"],
      ["GET", "/api/attachments/a.png"], ["POST", "/api/routines"], ["POST", "/api/routines/r/run"],
      ["POST", "/api/routine-runs/seen-all"],
      ["GET", "/api/calendar-calls"], ["POST", "/api/calendar-calls"],
      ["PATCH", "/api/calendar-calls/c1"], ["DELETE", "/api/calendar-calls/c1"],
      ["POST", "/api/calendar-calls/c1/room"],
      ["GET", "/api/bots"], ["GET", "/api/threads/t/messages"], ["GET", "/api/search"], ["GET", "/api/events"],
      ["GET", "/api/config"], ["GET", "/api/instances"], ["GET", "/api/webhooks"],
      ["GET", "/api/auth/session"], ["POST", "/api/auth/stream-ticket"], ["POST", "/api/auth/logout"],
      ["GET", "/api/bots/x/slack-management"], // a link to Admin, read-only
      ["GET", "/api/users/me/skills"], ["POST", "/api/users/me/skills"], ["PUT", "/api/users/me/skills/x"],
      ["PATCH", "/api/users/me/skills/x"], ["DELETE", "/api/users/me/skills/x"], // own folder only (handler binds /me)
      ["GET", "/api/bots/x/memory"], ["PUT", "/api/bots/x/memory"], ["GET", "/api/bots/x/memory/file"],
      ["DELETE", "/api/bots/x/memory/file"], ["POST", "/api/bots/x/memory/tidy"], // bot memory: handler requires bot owner or admin
      ["GET", "/api/bots/x/skills"], ["POST", "/api/bots/x/skills"], ["PATCH", "/api/bots/x/skills/s"],
      ["DELETE", "/api/bots/x/skills/s"], ["POST", "/api/bots/x/skill-template"], // per-bot skills: handler requires bot owner or admin
      ["GET", "/api/bots/x/soul"], ["POST", "/api/bots/x/soul/apply-file"], ["POST", "/api/bots/x/soul/discard-file"], // soul: handler requires bot owner or admin
    ] as const) expect(requiredScope(method, path), `${method} ${path}`).toBe("client");
    expect(requiredScope("GET", "/api/bots/x/system-prompt")).toBe("admin"); // assembled prompt stays admin-only
    for (const [method, path] of [
      ["POST", "/api/cli-test"], ["GET", "/api/cli-candidates"], ["PATCH", "/api/instances/claude"],
      ["POST", "/api/bots/x/computer/exec"], ["POST", "/api/bots/x/computer/join"], ["POST", "/api/local-computer/run"],
      ["GET", "/api/computers/boxes"], ["POST", "/api/computers/boxes/bx_23456789/delete"],
      ["POST", "/api/webhooks"], ["POST", "/api/webhooks/w/rotate"],
      ["PATCH", "/api/bots/x/model"], ["PATCH", "/api/groups/g/setup"], ["POST", "/api/teams/import"], ["GET", "/api/teams/scout"],
      ["PUT", "/api/section-context"], ["GET", "/api/threads/t/events"],
      ["POST", "/api/bots/x/checkpoints/restore"], ["GET", "/api/mcp/servers"], ["POST", "/api/mcp/servers"], ["POST", "/api/connectors/slack/authorize"],
      ["POST", "/api/bots/x/slack-management"], ["GET", "/api/bots/x/slack-management/extra"],
      ["PUT", "/api/config"], ["POST", "/api/auth/pairing"], ["GET", "/api/auth/sessions"], ["DELETE", "/api/auth/sessions/abc"],
      ["POST", "/api/auth/pair"], // handled before the gate; the gate itself never grants it
      ["GET", "/api/something-new"], // anything unlisted is admin until listed
    ] as const) expect(requiredScope(method, path), `${method} ${path}`).toBe("admin");
  });

  it("limits a client's bot and room edits to display fields, naming the field it refused", () => {
    expect(clientBotPatchViolation({ unread: true })).toBeNull();
    expect(clientBotPatchViolation({ pinned: true, color: "green" })).toBeNull();
    expect(clientBotPatchViolation({ avatarUrl: "/api/attachments/a.png", avatarCrop: "circle" })).toBeNull();
    expect(clientBotPatchViolation({ avatarZoom: 1.5, avatarFocusX: 0.2, avatarFocusY: 0.8 })).toBeNull();
    expect(clientBotPatchViolation({ mascotBody: "blob", bodyTexture: "none" })).toBeNull();
    expect(clientBotPatchViolation({ unread: true, autoApprove: true })).toBe("autoApprove");
    expect(clientBotPatchViolation({ cwd: "/" })).toBe("cwd");
    expect(clientBotPatchViolation([])).toBe("body");
    expect(clientGroupPatchViolation({ name: "Ops", unread: false })).toBeNull();
    expect(clientGroupPatchViolation({ cwd: "/tmp" })).toBe("cwd");
    expect(clientGroupPatchViolation({ memberIds: [] })).toBe("memberIds");
  });
});

describe("resolveRequestAuth", () => {
  let dir: string;
  let sessions: SessionRegistry;
  const cookieName = "relay_session_8799_env";
  const resolve = (headers: Record<string, string>, path = "/api/bots", method = "GET") =>
    resolveRequestAuth(request(headers, method), { sessions, cookieName, streamPath: "/api/events", url: new URL(path, "http://x") });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "relay-auth-"));
    sessions = new SessionRegistry({ file: join(dir, "sessions.json") });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function pairedToken(scopes: Array<"admin" | "client"> = ["admin", "client"]): string {
    const { code } = sessions.openPairing({ scopes });
    const result = sessions.exchange({ code, label: "test", source: "1.2.3.4" });
    if (!result.ok) throw new Error(result.error);
    return result.token;
  }

  it("keeps the loopback owner path exactly as before", () => {
    expect(resolve({ host: "127.0.0.1:8799" }).auth).toEqual({ kind: "loopback", scopes: ["admin", "client"] });
    expect(resolve({ host: "127.0.0.1:8799", origin: "http://localhost:8799" }).auth?.kind).toBe("loopback");
    const foreignHost = resolve({ host: "100.64.0.9:8799" });
    expect(foreignHost.auth).toBeNull();
    expect(foreignHost.status).toBe(403);
    expect(foreignHost.error).toMatch(/loopback host required.*pair this device/);
    const foreignOrigin = resolve({ host: "127.0.0.1:8799", origin: "https://evil.example" });
    expect(foreignOrigin.status).toBe(403);
    expect(foreignOrigin.error).toBe("forbidden: cross-origin request");
  });

  it("rejects revoked email cookies, bearers and tickets without falling back to loopback ownership", () => {
    let allowed: Array<"admin" | "client"> = ["admin", "client"];
    sessions = new SessionRegistry({ file: join(dir, "sessions.json"), emailScopes: () => allowed });
    const paired = pairedToken();
    const email = sessions.issue({ label: "browser", email: "person@example.test", scopes: ["admin", "client"] });
    const { ticket } = sessions.issueStreamTicket(email.session.id);
    expect(resolve({ host: "localhost", cookie: `${cookieName}=${email.token}` }).auth?.kind).toBe("session");
    allowed = ["client"];
    for (const host of ["bots.example.com", "localhost"]) {
      expect(resolve({ host, cookie: `${cookieName}=${email.token}` })).toMatchObject({ auth: null, status: 401 });
      expect(resolve({ host, authorization: `Bearer ${email.token}` })).toMatchObject({ auth: null, status: 401 });
      expect(resolve({ host }, `/api/events?ticket=${ticket}`)).toMatchObject({ auth: null, status: 401 });
    }
    expect(resolve({ host: "localhost", authorization: `Bearer ${paired}` }).auth?.kind).toBe("session");
    expect(resolve({ host: "localhost" }).auth?.kind).toBe("loopback");
  });

  it("renews a session only for a request that passed the origin and scope checks", () => {
    let clock = 1_700_000_000_000;
    sessions = new SessionRegistry({ file: join(dir, "sessions.json"), now: () => clock });
    const { code } = sessions.openPairing({ scopes: ["client"] });
    const result = sessions.exchange({ code, label: "phone", source: "10.0.0.2" });
    if (!result.ok) throw new Error(result.error);
    const { token, session } = result;
    clock += SESSION_TTL_MS / 2 + 1; // renewal is due from here on
    const csrf = resolve({ host: "bots.example.com", cookie: `${cookieName}=${token}`, origin: "https://evil.example" }, "/api/bots", "POST");
    expect(csrf.error).toBe("forbidden: cross-origin request");
    expect(sessions.list()[0]?.expiresAt).toBe(session.expiresAt); // a rejected request is not use
    const overScope = resolve({ authorization: `Bearer ${token}` }, "/api/bots", "POST");
    expect(overScope.status).toBe(403);
    expect(sessions.list()[0]?.expiresAt).toBe(session.expiresAt);
    const { ticket } = sessions.issueStreamTicket(session.id);
    const stream = resolve({ host: "bots.example.com" }, `/api/events?ticket=${ticket}`);
    expect(stream.auth?.kind === "session" && stream.auth.via).toBe("ticket");
    expect(sessions.list()[0]?.expiresAt).toBe(session.expiresAt); // a stream alone is not use
    const ok = resolve({ host: "bots.example.com", cookie: `${cookieName}=${token}`, origin: "http://bots.example.com" });
    expect(ok.auth?.kind).toBe("session");
    expect(sessions.list()[0]?.expiresAt).toBe(clock + SESSION_TTL_MS);
    clock += SESSION_TTL_MS + 1;
    const expired = resolve({ host: "bots.example.com", cookie: `${cookieName}=${token}`, origin: "http://bots.example.com" });
    expect(expired.status).toBe(401);
    expect(sessions.list()).toEqual([]); // expired: gone, not renewed
  });

  it("never grants loopback trust to a request that came through a proxy, whatever Host it carries", () => {
    expect(isProxied(request({ host: "localhost", "x-forwarded-for": "203.0.113.9" }))).toBe(true);
    expect(isProxied(request({ host: "localhost", "x-forwarded-proto": "https" }))).toBe(true);
    expect(isProxied(request({ host: "localhost" }))).toBe(false);
    const viaProxy = resolve({ host: "localhost", "x-forwarded-for": "203.0.113.9" });
    expect(viaProxy.auth).toBeNull();
    expect(viaProxy.status).toBe(403);
    expect(viaProxy.error).toMatch(/came through a proxy.*pair this device/);
    const rewritten = resolve({ host: "127.0.0.1:8799", "x-forwarded-proto": "https", "x-forwarded-for": "203.0.113.9" });
    expect(rewritten.auth).toBeNull();
    // a paired session through the same proxy is fine
    const token = pairedToken();
    expect(resolve({ host: "localhost", "x-forwarded-for": "203.0.113.9", authorization: `Bearer ${token}` }).auth?.kind).toBe("session");
  });

  it("admits a bearer session from any host and reports how it authenticated", () => {
    const token = pairedToken();
    const r = resolve({ host: "100.64.0.9:8799", authorization: `Bearer ${token}` });
    expect(r.auth?.kind).toBe("session");
    expect(r.auth?.kind === "session" && r.auth.via).toBe("bearer");
  });

  it("admits the cookie only same-origin, so a foreign page cannot ride it", () => {
    const token = pairedToken();
    const ok = resolve({ host: "bots.example.com", cookie: `${cookieName}=${token}`, origin: "http://bots.example.com" });
    expect(ok.auth?.kind).toBe("session");
    const csrf = resolve({ host: "bots.example.com", cookie: `${cookieName}=${token}`, origin: "https://evil.example" }, "/api/bots", "POST");
    expect(csrf.auth).toBeNull();
    expect(csrf.status).toBe(403);
    expect(csrf.error).toBe("forbidden: cross-origin request");
  });

  it("lets a browser sign-in's session make changes only when the browser says the request is its own page's", () => {
    const { credential } = sessions.openPairing({ browser: true, owner: "ada@example.test" });
    const signedIn = sessions.exchange({ code: credential, label: "Chrome on Mac", source: "1.2.3.4", browser: true });
    if (!signedIn.ok) throw new Error(signedIn.error);
    const cookie = `${cookieName}=${signedIn.token}`;
    const cloud = { host: "relay-u-0123456789ab.fly.dev", "x-forwarded-proto": "https", cookie };
    // Reading needs nothing more.
    expect(resolve(cloud).auth?.kind).toBe("session");
    // A change: the browser's Origin, or its Sec-Fetch-Site, must say same-origin.
    expect(resolve({ ...cloud, origin: "https://relay-u-0123456789ab.fly.dev" }, "/api/bots", "POST").auth?.kind).toBe("session");
    expect(resolve({ ...cloud, "sec-fetch-site": "same-origin" }, "/api/bots", "DELETE").auth?.kind).toBe("session");
    for (const [headers, method] of [[{}, "POST"], [{}, "PUT"], [{}, "PATCH"], [{}, "DELETE"], [{ "sec-fetch-site": "none" }, "POST"], [{ "sec-fetch-site": "cross-site" }, "POST"],
      [{ "sec-fetch-site": "same-site" }, "POST"], [{ origin: "https://evil.example", "sec-fetch-site": "same-origin" }, "POST"]] as const) {
      const refused = resolve({ ...cloud, ...headers }, "/api/bots", method);
      expect(refused.auth, `${method} ${JSON.stringify(headers)}`).toBeNull();
      expect(refused.status).toBe(403);
    }
    expect(resolve(cloud, "/api/bots", "POST").error).toBe("forbidden: this browser's session makes changes only from its own page");
    // Any other session's cookie keeps the old rule: a missing Origin passes.
    const paired = pairedToken();
    expect(resolve({ host: "relay-u-0123456789ab.fly.dev", "x-forwarded-proto": "https", cookie: `${cookieName}=${paired}` }, "/api/bots", "POST").auth?.kind).toBe("session");
    expect(provesSameOrigin(request({ host: "a.example", origin: "http://a.example" }))).toBe(true);
    expect(provesSameOrigin(request({ host: "a.example" }))).toBe(false);
    // A foreign Origin is never outvoted by Sec-Fetch-Site.
    expect(provesSameOrigin(request({ host: "a.example", origin: "https://evil.example", "sec-fetch-site": "same-origin" }))).toBe(false);
  });

  it("accepts a stream ticket on the event stream only, once", () => {
    const token = pairedToken();
    const session = sessions.authenticate(token);
    if (!session) throw new Error("no session");
    const { ticket } = sessions.issueStreamTicket(session.id);
    expect(resolve({ host: "bots.example.com" }, `/api/events?ticket=${ticket}`).auth?.kind).toBe("session");
    expect(resolve({ host: "bots.example.com" }, `/api/events?ticket=${ticket}`).status).toBe(401);
    const { ticket: other } = sessions.issueStreamTicket(session.id);
    expect(resolve({ host: "bots.example.com" }, `/api/bots?ticket=${other}`).auth).toBeNull();
  });

  it("enforces scope: a client-only session cannot manage pairing or write config", () => {
    const token = pairedToken(["client"]);
    const denied = resolve({ host: "bots.example.com", authorization: `Bearer ${token}` }, "/api/auth/pairing", "POST");
    expect(denied.status).toBe(403);
    expect(denied.error).toContain("lacks the admin scope");
    const mcpDenied = resolve(
      { host: "bots.example.com", authorization: `Bearer ${token}` },
      "/api/mcp/servers/github/test",
      "POST",
    );
    expect(mcpDenied.status).toBe(403);
    expect(mcpDenied.error).toContain("lacks the admin scope");
    expect(resolve({ host: "bots.example.com", authorization: `Bearer ${token}` }, "/api/bots").auth?.kind).toBe("session");
  });

  it.each([
    ["GET", "/api/settings/custom-domain"],
    ["POST", "/api/settings/custom-domain"],
    ["DELETE", "/api/settings/custom-domain"],
    ["GET", "/api/instances/codex/auth/status?flowId=private-device-flow"],
    ["POST", "/api/instances/codex/auth/start"],
    ["POST", "/api/instances/codex/auth/cancel"],
    ["POST", "/api/instances/codex/auth/sign-out"],
    ["POST", "/api/instances/claude-work/auth/sign-out"],
    ["GET", "/api/usage?from=2026-09-01&to=2026-09-30"],
    ["GET", "/api/usage.csv?from=2026-09-01&to=2026-09-30"],
    ["POST", "/api/keys/test"],
    ["GET", "/api/fleet"],
    ["POST", "/api/fleet/workspaces"],
    ["DELETE", "/api/fleet/workspaces/acme"],
    ["POST", "/api/fleet/upgrade"],
    ["POST", "/api/instances/antigravity/auth/complete"],
  ])("requires admin for server Settings: %s %s", (method, path) => {
    expect(requiredScope(method, path.split("?")[0]!)).toBe("admin");
    const client = pairedToken(["client"]);
    const admin = pairedToken(["admin"]);
    const headers = { host: "bots.example.com", "x-forwarded-proto": "https", origin: "https://bots.example.com" };
    // Both app bearer sessions and same-origin browser cookies must enforce
    // the boundary: a client cannot read login codes or change pairing URLs.
    const clientCredentials: Record<string, string>[] = [{ authorization: `Bearer ${client}` }, { cookie: `${cookieName}=${client}` }];
    for (const credential of clientCredentials) {
      const denied = resolve({ ...headers, ...credential }, path, method);
      expect(denied.auth).toBeNull();
      expect(denied.status).toBe(403);
      expect(denied.error).toContain("lacks the admin scope");
    }
    expect(resolve({ ...headers, authorization: `Bearer ${admin}` }, path, method).auth?.kind).toBe("session");
    expect(resolve(headers, path, method).auth).toBeNull();
  });

  it("explains a dead credential instead of silently falling back, even on loopback", () => {
    const token = pairedToken();
    const session = sessions.authenticate(token);
    if (!session) throw new Error("no session");
    sessions.revoke(session.id);
    const remote = resolve({ host: "bots.example.com", authorization: `Bearer ${token}` });
    expect(remote.status).toBe(401);
    expect(remote.error).toMatch(/expired or was revoked; pair this device again/);
    // A rejected credential must never become a more powerful identity.
    expect(resolve({ host: "127.0.0.1:8799", cookie: `${cookieName}=${token}` })).toMatchObject({ auth: null, status: 401 });
  });
});

describe("loopback trust: owner on one person's machine, service on a shared workspace", () => {
  let dir: string;
  let sessions: SessionRegistry;
  const cookieName = "relay_session_8799_env";
  const local = { host: "127.0.0.1:8799" };
  const check = (method: string, path: string, options: { trust?: "owner" | "service"; headers?: Record<string, string> } = {}) =>
    resolveRequestAuth(request({ ...local, ...options.headers }, method), {
      sessions, cookieName, streamPath: "/api/events", url: new URL(path, "http://x"),
      ...(options.trust ? { loopbackTrust: options.trust } : {}),
    });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "relay-auth-trust-"));
    sessions = new SessionRegistry({ file: join(dir, "sessions.json") });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  // The only loopback-without-session calls a service-trust server admits:
  // liveness/identity (no data), the turn-scoped bot capability routes, and
  // the test-only capability mint.
  const SERVICE_CALLS: Array<[string, string]> = [
    ["GET", "/api/health"],
    ["GET", "/api/auth/session"],
    ["POST", "/api/internal/ask-bot"],
    ["GET", "/api/internal/agents"],
    ["POST", "/api/internal/hook"],
    ["POST", "/api/testing/internal-capability"],
  ];
  // Admin changes and every data route a bot's shell must not reach as the
  // owner. A local caller without a session gets 404, not a filtered answer.
  const ADMIN_CALLS: Array<[string, string]> = [
    ["PUT", "/api/config"], ["PATCH", "/api/config"], ["GET", "/api/config"],
    ["POST", "/api/webhooks"], ["GET", "/api/webhooks"],
    ["GET", "/api/auth/sessions"], ["DELETE", "/api/auth/sessions/sess-admin"], ["POST", "/api/auth/pairing"],
    ["POST", "/api/bots"], ["PATCH", "/api/bots/bot-1"], ["DELETE", "/api/bots/bot-1"],
    ["POST", "/api/instances"], ["POST", "/api/mcp-servers"],
    ["POST", "/api/keys/test"], ["GET", "/api/usage"], ["GET", "/api/decisions"], ["GET", "/api/decisions.csv"],
    ["POST", "/api/fleet/workspaces"], ["POST", "/api/settings/custom-domain"], ["POST", "/api/workspace-backup/export"],
    // data reads and ordinary sends and answers go through a person's session
    ["GET", "/api/bots?messages=0"],
    ["GET", "/api/threads/thread-1/messages?limit=0"],
    ["GET", "/api/threads/thread-1/messages?limit=200&before=m-1"],
    ["GET", "/api/attachments/0b3c9f2e-1a2b-4c5d-8e9f-0a1b2c3d4e5f.png"],
    ["POST", "/api/bots/bot-1/tasks"], ["POST", "/api/bots/bot-1/messages/guarded"],
    ["GET", "/api/bots/bot-1/requests/job_0123456789abcdef?threadId=thread-1"],
    ["POST", "/api/bots/bot-1/requests/job_0123456789abcdef/interrupt"],
    ["DELETE", "/api/bots/bot-1/queue/queue-1"], ["POST", "/api/threads/thread-1/respond"],
    ["POST", "/api/bots/bot-1/messages"], ["POST", "/api/bots/bot-1/respond"], ["POST", "/api/bots/bot-1/always-allow"],
    ["POST", "/api/groups/room-1/messages"], ["POST", "/api/routines"], ["GET", "/api/events"],
  ];

  it("keeps the owner exactly as before when no trust is given or trust is owner", () => {
    for (const trust of [undefined, "owner"] as const) {
      for (const [method, path] of [...SERVICE_CALLS, ...ADMIN_CALLS]) {
        expect(check(method, path, { trust }).auth, `${method} ${path}`).toEqual({ kind: "loopback", scopes: ["admin", "client"] });
      }
    }
  });

  it("lets a service reach only its routes, as a client without admin", () => {
    for (const [method, path] of SERVICE_CALLS) {
      expect(check(method, path, { trust: "service" }).auth, `${method} ${path}`).toEqual({ kind: "loopback", scopes: ["client"], trust: "service" });
    }
    for (const [method, path] of ADMIN_CALLS) {
      const denied = check(method, path, { trust: "service" });
      expect(denied.auth, `${method} ${path}`).toBeNull();
      // 404 hides even the route's existence from a session-less local caller.
      expect(denied.status, `${method} ${path}`).toBe(404);
      expect(denied.error).toMatch(/shared server.*sign in/);
    }
  });

  it("still admits a real session with its own scopes on a service-trust server", () => {
    const admin = sessions.issue({ label: "Laptop", scopes: ["admin", "client"] });
    const member = sessions.issue({ label: "Phone", scopes: ["client"] });
    expect(check("PUT", "/api/config", { trust: "service", headers: { authorization: `Bearer ${admin.token}` } }).auth?.kind).toBe("session");
    expect(check("POST", "/api/bots/bot-1/messages", { trust: "service", headers: { authorization: `Bearer ${member.token}` } }).auth?.kind).toBe("session");
    expect(check("PUT", "/api/config", { trust: "service", headers: { authorization: `Bearer ${member.token}` } }).status).toBe(403);
  });

  it("defaults to service on a hosted workspace, owner elsewhere, and lets the operator choose", () => {
    const pick = (env: NodeJS.ProcessEnv, flags: { hostedWorkspace?: boolean } = {}) =>
      resolveLoopbackTrust({ env, hostedWorkspace: false, ...flags });
    expect(pick({})).toEqual({ trust: "owner", reason: "self-hosted default" });
    expect(pick({}, { hostedWorkspace: true })).toEqual({ trust: "service", reason: "hosted workspace" });
    expect(pick({ RELAY_LOOPBACK_TRUST: "service" })).toEqual({ trust: "service", reason: "RELAY_LOOPBACK_TRUST" });
    expect(pick({ RELAY_LOOPBACK_TRUST: " Service " }).trust).toBe("service");
    const forced = pick({ RELAY_LOOPBACK_TRUST: "owner" }, { hostedWorkspace: true });
    expect(forced.trust).toBe("owner");
    expect(forced.warning).toMatch(/shared workspace/);
    const typo = pick({ RELAY_LOOPBACK_TRUST: "own3r\n" });
    expect(typo.trust).toBe("service");
    expect(typo.warning).toMatch(/not owner or service/);
    expect(typo.warning).not.toContain("\n");
    expect(pick({ RELAY_LOOPBACK_TRUST: "" }).trust).toBe("owner");
  });

  it("is always service on a Relay Cloud home, where a local request is only ever a process on the machine", () => {
    const pick = (env: NodeJS.ProcessEnv) => resolveLoopbackTrust({ env, hostedWorkspace: false, cloudHome: true });
    expect(pick({})).toEqual({ trust: "service", reason: "Relay Cloud home" });
    expect(pick({ RELAY_LOOPBACK_TRUST: "service" })).toEqual({ trust: "service", reason: "Relay Cloud home" });
    const forced = pick({ RELAY_LOOPBACK_TRUST: "owner" });
    expect(forced.trust).toBe("service");
    expect(forced.warning).toMatch(/ignored on a Relay Cloud home/);
  });

  it("lets only the CLI that started the server, holding its secret, mint a pairing code under service trust", () => {
    const secret = "c".repeat(43);
    const as = (method: string, path: string, header?: string, token: string | null = secret) =>
      resolveRequestAuth(request({ ...local, ...(header ? { "x-relay-cli-owner": header } : {}) }, method), {
        sessions, cookieName, streamPath: "/api/events", url: new URL(path, "http://x"), loopbackTrust: "service", cliOwnerToken: token ?? undefined,
      });
    expect(as("POST", "/api/auth/pairing", secret).auth).toEqual({ kind: "loopback", scopes: ["admin", "client"] });
    expect(as("GET", "/api/auth/pairing", secret).auth?.kind).toBe("loopback");
    // nothing else opens with it, and nothing opens without it
    for (const [method, path] of [["PUT", "/api/config"], ["GET", "/api/auth/sessions"], ["DELETE", "/api/auth/pairing"], ["POST", "/api/bots"]] as const) {
      expect(as(method, path, secret).auth, `${method} ${path}`).toBeNull();
    }
    expect(as("POST", "/api/auth/pairing").auth).toBeNull();
    expect(as("POST", "/api/auth/pairing", "d".repeat(43)).auth).toBeNull();
    expect(as("POST", "/api/auth/pairing", "", null).auth).toBeNull();
    expect(as("POST", "/api/auth/pairing", secret, null).auth).toBeNull();
  });
});
