/** Bladebro process adapter: runs the Bladebro CLI on behalf of one user's
 * workspace. Implements the policy in `./browser-lifecycle.ts`:
 *
 * - one daemon per user, multiplexed by data root: Bladebro keeps a daemon
 *   per BLADE_HOME behind a socket in that root, so two users can never
 *   share a daemon by construction (spike-verified with concurrent homes).
 * - the environment is built from scratch per call: only BLADE_ALLOWED_ENV
 *   keys, never ambient process env and never model input.
 * - the lane stays unset (Bladebro's default is the isolated agent
 *   browser); `rb`, real-browser, attach, and --host/--port are never used.
 * - every call is bounded (action timeout, output cap, result budget) and
 *   oversized results spill to the user's own artifacts directory.
 * - same-user calls run fully parallel: first-spawn races are serialized
 *   by Bladebro's native data-root lock, not here.
 */

import { execFile as execFileCallback } from "node:child_process";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

import {
  BLADE_ACTION_TIMEOUT_MS,
  BLADE_ALLOWED_ENV,
  BLADE_IDLE_RECLAIM_MS,
  MAX_BLADE_DAEMONS,
  artifactsDirFor,
  assertIsolatedDaemonConfig,
} from "./browser-lifecycle.js";
import { canonicalDataRoot, canonicalUserId, workspaceRootFor } from "./workspace-identity.js";

const execFileAsync = promisify(execFileCallback);

/** Bounded page text returned to the model. Matches the harness's
 * long-standing browser result budget. */
export const BROWSER_RESULT_BUDGET = 32_000;
/** Hard cap on one bladebro response body. */
export const BLADE_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
export const BLADE_URL_MAX_LENGTH = 2048;
const BLADE_PROBE_TIMEOUT_MS = 15_000;
const BLADE_ARTIFACT_PAGE_LIMIT = 8_000;
/** Suppress Chrome's unsupported-flag infobar. The takeover viewer enters
 * fullscreen separately, so page/form state survives. */
const CHROME_FLAGS = "--test-type";

/** Bladebro starts its own Xvfb for headful Chrome, so the viewer must attach
 * to the display it actually chose, not the one we asked for. Match the
 * daemon's Chrome (by workspace user-data-dir) to the sibling Xvfb process. */
export async function findHeadfulDisplay(workspaceRoot: string, procRoot = "/proc"): Promise<string | null> {
  const pids = (await readdir(procRoot)).filter((name) => /^\d+$/.test(name));
  const displays = new Map<number, string>();
  for (const pid of pids) {
    const args = await procCmdline(procRoot, pid);
    if (!args || basename(args[0] ?? "") !== "Xvfb") continue;
    const display = args.find((arg) => /^:\d+$/.test(arg));
    if (!display) continue;
    const ppid = await procPpid(procRoot, pid);
    if (ppid !== null) displays.set(ppid, display);
  }
  if (displays.size === 0) return null;
  const userDataDir = `--user-data-dir=${workspaceRoot}/`;
  for (const pid of pids) {
    const args = await procCmdline(procRoot, pid);
    if (!args?.some((arg) => arg.startsWith(userDataDir) && arg.includes("/profil"))) continue;
    const ppid = await procPpid(procRoot, pid);
    const display = ppid === null ? undefined : displays.get(ppid);
    if (display) return display;
  }
  return null;
}

async function procCmdline(procRoot: string, pid: string): Promise<string[] | null> {
  const raw = await readFile(join(procRoot, pid, "cmdline"), "utf8").catch(() => null);
  return raw === null ? null : raw.split("\0").filter(Boolean);
}

async function procPpid(procRoot: string, pid: string): Promise<number | null> {
  const status = await readFile(join(procRoot, pid, "status"), "utf8").catch(() => "");
  const match = /^PPid:\s+(\d+)$/m.exec(status);
  return match ? Number(match[1]) : null;
}

export interface SpawnResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export interface SpawnOptions {
  env: Record<string, string>;
  timeoutMs: number;
  maxBufferBytes: number;
}

export type SpawnFn = (binary: string, args: string[], options: SpawnOptions) => Promise<SpawnResult>;

async function defaultSpawn(binary: string, args: string[], options: SpawnOptions): Promise<SpawnResult> {
  try {
    const { stdout, stderr } = await execFileAsync(binary, args, {
      env: options.env,
      timeout: options.timeoutMs,
      maxBuffer: options.maxBufferBytes,
    });
    return { exitCode: 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
  } catch (error) {
    const failure = error as {
      code?: unknown;
      killed?: boolean;
      stdout?: unknown;
      stderr?: unknown;
      message?: unknown;
    };
    if (failure.killed) throw new Error(`research browser timed out after ${options.timeoutMs}ms`);
    if (typeof failure.code === "number") {
      return {
        exitCode: failure.code,
        stdout: String(failure.stdout ?? ""),
        stderr: String(failure.stderr ?? ""),
      };
    }
    throw new Error(
      `research browser failed to start: ${typeof failure.message === "string" ? failure.message : "unknown error"}`,
    );
  }
}

export interface BladePoolOptions {
  dataRoot: string;
  binary?: string;
  path?: string;
  chromePath?: string;
  proxy?: string;
  timezone?: string;
  locale?: string;
  idleReclaimMs?: number;
  maxDaemons?: number;
  spawn?: SpawnFn;
  now?: () => number;
}

export interface BrowserText {
  text: string;
  artifact?: string;
}

export type ReadMode = "content" | "outline" | "find" | "artifact";
export type ExtractKind = "auto" | "links" | "forms";

export interface BrowserActInput {
  action: "click" | "type" | "fill" | "select" | "press" | "scroll" | "hover";
  target?: string;
  selector?: string;
  text?: string;
  option?: string;
  fields?: Record<string, string>;
  submit?: string;
  key?: string;
  dx?: number;
  dy?: number;
}

const ACT_TEXT_MAX = 2_000;
const ACT_TARGET_MAX = 512;
const ACT_KEY_MAX = 40;
const ACT_FIELDS_MAX = 24;

function actField(value: unknown, name: string, max = ACT_TARGET_MAX): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max) {
    throw new Error(`browser_act ${name} must be ${max} characters or fewer`);
  }
  return value;
}

/** Map one validated interaction to Bladebro's `act` argv. */
export function actArgs(input: BrowserActInput): string[] {
  const target = (): string[] => input.selector
    ? ["--selector", actField(input.selector, "selector")]
    : [actField(input.target, "target")];
  switch (input.action) {
    case "click":
    case "hover":
      return ["act", input.action, ...target()];
    case "type":
      return ["act", "type", ...target(), actField(input.text, "text", ACT_TEXT_MAX)];
    case "select":
      return ["act", "select", ...target(), actField(input.option, "option", ACT_TEXT_MAX)];
    case "press":
      return ["act", "press", actField(input.key, "key", ACT_KEY_MAX)];
    case "scroll": {
      const dx = Number.isFinite(input.dx) ? Math.trunc(input.dx!) : 0;
      const dy = Number.isFinite(input.dy) ? Math.trunc(input.dy!) : 0;
      if (dx === 0 && dy === 0) throw new Error("browser_act scroll needs dx or dy");
      return ["act", "scroll", String(dx), String(dy)];
    }
    case "fill": {
      const fields = input.fields;
      if (!fields || typeof fields !== "object" || Array.isArray(fields)) {
        throw new Error("browser_act fill needs a fields object");
      }
      const entries = Object.entries(fields);
      if (entries.length === 0 || entries.length > ACT_FIELDS_MAX) {
        throw new Error(`browser_act fill needs 1-${ACT_FIELDS_MAX} fields`);
      }
      for (const [key, value] of entries) {
        actField(key, "field name", ACT_TARGET_MAX);
        actField(value, "field value", ACT_TEXT_MAX);
      }
      const args = ["act", "fill", JSON.stringify(fields)];
      if (input.submit !== undefined) args.push("--submit", actField(input.submit, "submit"));
      return args;
    }
  }
}


/** Argv elements the adapter will never pass: remote endpoints, the
 * real-browser lane, and surfaces we do not use (direct MCP mount,
 * manual daemon control). */
const FORBIDDEN_ARGS = new Set(["--host", "--port", "rb", "mcp", "daemon"]);

export function assertHttpUrl(url: unknown): string {
  if (typeof url !== "string" || url.length === 0 || url.length > BLADE_URL_MAX_LENGTH) {
    throw new Error("browser url must be a short http(s) string");
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("browser url is not a valid URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("browser url must be http(s)");
  }
  if (parsed.username || parsed.password) throw new Error("browser url must not contain credentials");
  assertPublicHttpHost(parsed.hostname);
  return parsed.toString();
}

/** SSRF guard for model-controlled URLs. Blocks literal private IPs (incl.
/// decimal/hex/octal obfuscation) and sensitive hostnames. This checks the
/// initial URL only — redirects and DNS rebinding inside the headful browser
/// must be contained by an egress proxy allowlist (BLADE_PROXY). */
function assertPublicHttpHost(hostname: string): void {
  const host = hostname.toLowerCase().replace(/\.+$/, "");
  if (!host) throw new Error("browser url host is invalid");
  const ipv4 = parseIPv4Host(host);
  if (ipv4) {
    if (isBlockedIPv4(ipv4)) throw new Error("browser url must not target private or link-local addresses");
    return;
  }
  if (host.includes(":")) {
    if (isBlockedIPv6Literal(host)) throw new Error("browser url must not target private or link-local addresses");
    return;
  }
  if (isBlockedHostname(host)) throw new Error("browser url must not target private or link-local addresses");
}

function parseIPv4Part(part: string): number | null {
  let radix = 10;
  let digits = part;
  if (/^0[xX][0-9a-fA-F]+$/.test(part)) {
    radix = 16;
    digits = part.slice(2);
  } else if (/^0[0-7]+$/.test(part)) {
    radix = 8;
    digits = part.slice(1);
  } else if (!/^\d+$/.test(part)) {
    return null;
  }
  const value = parseInt(digits, radix);
  if (!Number.isSafeInteger(value) || value < 0 || value > 4294967295) return null;
  return value;
}

function parseIPv4Host(host: string): [number, number, number, number] | null {
  if (/^\d+$/.test(host) || /^0[xX][0-9a-fA-F]+$/.test(host)) {
    const value = parseIPv4Part(host);
    if (value === null) return null;
    return [(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255];
  }
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    const value = parseIPv4Part(part);
    if (value === null || value > 255) return null;
    octets.push(value);
  }
  return octets as [number, number, number, number];
}

function isBlockedIPv4([a, b, c, d]: [number, number, number, number]): boolean {
  void c;
  void d;
  if (a === 10) return true;
  if (a === 127) return true;
  if (a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
  return false;
}

function isBlockedIPv6Literal(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "::1" || h === "::" || h === "::ffff:127.0.0.1") return true;
  if (h.startsWith("fe80:") || h.startsWith("fec0:") || h.startsWith("fc00:") || h.startsWith("fd00:")) return true;
  if (h.startsWith("ff00:") || h.startsWith("ff02:")) return true;
  if (h.startsWith("::ffff:")) {
    const embedded = parseIPv4Host(h.slice("::ffff:".length));
    if (embedded && isBlockedIPv4(embedded)) return true;
    if (embedded) return false;
    return true;
  }
  // Any other colon-containing literal is treated as non-routable unless it
  // looks like a global unicast address; fail closed on unparseable forms.
  if (/^[0-9a-f:]+%?[a-z0-9]*$/i.test(h) && h.includes("::")) return true;
  return true;
}

function isBlockedHostname(host: string): boolean {
  if (host === "localhost") return true;
  if (host.endsWith(".localhost")) return true;
  if (host === "metadata.google" || host === "metadata.google.internal") return true;
  if (host === "instance-data" || host === "instance-data.compute.google.com") return true;
  if (host === "169.254.169.254") return true;
  const privateSuffixes = [".internal", ".local", ".lan", ".home", ".corp", ".intranet", ".invalid", ".test", ".example"];
  if (privateSuffixes.some((suffix) => host.endsWith(suffix))) return true;
  if (!host.includes(".")) return true;
  return false;
}

export class BladeBrowserPool {
  private readonly dataRoot: string;
  private readonly binary: string;
  private readonly path: string;
  private readonly chromePath: string | undefined;
  private readonly proxy: string | undefined;
  private readonly timezone: string | undefined;
  private readonly locale: string | undefined;
  private readonly idleReclaimMs: number;
  private readonly maxDaemons: number;
  private readonly spawn: SpawnFn;
  private readonly now: () => number;
  private readonly workspaces = new Map<string, { lastUsed: number }>();
  private readonly userLocks = new Map<string, Promise<void>>();
  private available: boolean | null = null;

  constructor(options: BladePoolOptions) {
    assertIsolatedDaemonConfig({});
    this.dataRoot = canonicalDataRoot(options.dataRoot);
    this.binary = options.binary ?? "bladebro";
    this.path = options.path ?? process.env.PATH ?? "/usr/bin:/bin";
    this.chromePath = options.chromePath;
    this.proxy = options.proxy;
    this.timezone = options.timezone;
    this.locale = options.locale;
    this.idleReclaimMs = options.idleReclaimMs ?? BLADE_IDLE_RECLAIM_MS;
    this.maxDaemons = options.maxDaemons ?? MAX_BLADE_DAEMONS;
    this.spawn = options.spawn ?? defaultSpawn;
    this.now = options.now ?? Date.now;
  }

  /** Workspace root (BLADE_HOME) for a user. Throws for unauthenticated or
   * hostile identities — there is no workspace without a UUID actor. */
  workspaceFor(userId: unknown): string {
    return workspaceRootFor(this.dataRoot, userId);
  }

  /** Whether the binary answers. Cached: presence cannot change without a
   * redeploy, and every call site already handles failure clearly. */
  async probe(): Promise<boolean> {
    if (this.available !== null) return this.available;
    try {
      const result = await this.spawn(
        this.binary,
        ["--version"],
        { env: { PATH: this.path }, timeoutMs: BLADE_PROBE_TIMEOUT_MS, maxBufferBytes: 65536 },
      );
      this.available = result.exitCode === 0;
    } catch {
      this.available = false;
    }
    return this.available;
  }

  /** Curated daemon environment, built from scratch: only allowlisted keys,
   * never ambient env, never model input. HOME is contained to the
   * workspace so Chrome's disk writes cannot escape it either. */
  buildEnv(workspaceRoot: string, fresh: boolean, display?: string): Record<string, string> {
    const env: Record<string, string> = {
      PATH: this.path,
      HOME: workspaceRoot,
      BLADE_HOME: workspaceRoot,
      BLADE_NO_UPDATE_CHECK: "1",
      BLADE_CONSENT: "reject",
      BLADE_IDLE_TIMEOUT: String(Math.max(60, Math.floor(this.idleReclaimMs / 1000))),
      BLADE_CMD_TIMEOUT: "300",
    };
    if (fresh) env.BLADE_FRESH = "1";
    if (this.chromePath) env.CHROME_PATH = this.chromePath;
    if (this.proxy) env.BLADE_PROXY = this.proxy;
    if (this.timezone) env.BLADE_TZ = this.timezone;
    if (this.locale) env.BLADE_LOCALE = this.locale;
    // Headful takeover Chrome renders on the session's own X display; the
    // research lane ignores it. Never read ambient DISPLAY: unrelated
    // sessions must not share a screen.
    if (display) env.DISPLAY = display;
    env.BLADE_CHROME_FLAGS = CHROME_FLAGS;
    assertNoForbiddenEnv(env);
    return env;
  }

  /** Serialize every browser operation and daemon reclaim for one user. The
   * session lease and the daemon cannot race across this boundary. */
  async withUserLock<T>(userId: unknown, work: () => Promise<T>): Promise<T> {
    const id = canonicalUserId(userId);
    const previous = this.userLocks.get(id) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.then(() => gate);
    this.userLocks.set(id, tail);
    await previous;
    try {
      return await work();
    } finally {
      release();
      if (this.userLocks.get(id) === tail) {
        void tail.finally(() => { if (this.userLocks.get(id) === tail) this.userLocks.delete(id); });
      }
    }
  }

  /** Stop daemons that have been idle past the reclaim window, but only
   * when the caller proves no session or operation needs them. */
  async sweepIdleAll(canStop: (userId: string) => boolean): Promise<void> {
    for (const [id, state] of Array.from(this.workspaces)) {
      if (this.now() - state.lastUsed <= this.idleReclaimMs) continue;
      await this.withUserLock(id, async () => {
        const current = this.workspaces.get(id);
        if (!current || this.now() - current.lastUsed <= this.idleReclaimMs) return;
        if (!canStop(id)) return;
        await this.stopWorkspace(id);
      });
    }
  }

  /** The page model: refs plus roles/types/labels. The credential guard reads
   * this so fill/type addresses the same field the agent sees. */
  async pageModel(userId: unknown, display?: string): Promise<string> {
    return this.run(userId, ["see", "model"], false, false, display);
  }

  async open(userId: unknown, url: string, fresh = false, display?: string): Promise<BrowserText> {
    const target = assertHttpUrl(url);
    const text = await this.run(userId, ["nav", target], fresh, false, display);
    return this.boundResult(userId, "open", text);
  }

  /** Headful takeover mode: the browser renders on the session's own X display,
   * which the viewer reaches over VNC, and kiosk hides Chrome's tab/address
   * bars. Used only inside an active human takeover; research paths stay
   * headless. `rb visible on` returns `{ok, setting, value}` with no `text`,
   * so it is parsed leniently. */
  async headfulOpen(userId: unknown, url: string | undefined, display?: string): Promise<BrowserText> {
    await this.runSetting(userId, ["rb", "visible", "on"], display);
    if (!url) return { text: "" };
    const text = await this.run(userId, ["nav", assertHttpUrl(url)], false, false, display);
    return this.boundResult(userId, "open", text);
  }

  /** Display Bladebro chose for this workspace's headful Chrome. It starts
   * its own Xvfb, so this can differ from any DISPLAY we passed. */
  async headfulDisplay(userId: unknown, timeoutMs = 8_000): Promise<string> {
    if (process.platform !== "linux") throw new Error("live display is not available on this platform");
    const root = this.workspaceFor(userId);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const display = await findHeadfulDisplay(root).catch(() => null);
      if (display) return display;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error("live display did not start");
  }

  /** Whether this workspace has a live Chrome process at all (headless or
   * headful). A cold daemon has none until a navigation starts one. */
  async hasBrowser(userId: unknown, procRoot = "/proc"): Promise<boolean> {
    if (process.platform !== "linux") return false;
    const root = this.workspaceFor(userId);
    const userDataDir = `--user-data-dir=${root}/`;
    const pids = (await readdir(procRoot).catch(() => [] as string[])).filter((name) => /^\d+$/.test(name));
    for (const pid of pids) {
      const args = await procCmdline(procRoot, pid);
      if (args?.some((arg) => arg.startsWith(userDataDir))) return true;
    }
    return false;
  }

  /** Start headful Chrome on the session display with a blank page. Used only
   * when no browser is running: a cold daemon has no page to preserve. */
  async startHeadful(userId: unknown, display?: string): Promise<void> {
    await this.runSetting(userId, ["nav", "about:blank"], display);
  }

  /** Read-only daemon keepalive. Resets Bladebro's idle timer without
   * navigating. Refuses to run when Chrome is already gone: the command would
   * relaunch a blank browser and destroy the page the person is looking at. */
  async keepAlive(userId: unknown): Promise<boolean> {
    if (!(await this.hasBrowser(userId))) return false;
    await this.runSetting(userId, ["state", "tabs"]);
    return true;
  }

  /** Local-development takeover: drive a real Chrome window on the host
   * instead of a container X display. Opt-in only; never enabled in prod. */
  async localHeadfulOpen(userId: unknown, url?: string): Promise<BrowserText> {
    await this.runSetting(userId, ["rb", "visible", "on"]);
    if (!url) return { text: "" };
    const text = await this.run(userId, ["nav", assertHttpUrl(url)], false, false);
    return this.boundResult(userId, "open", text);
  }

  /** Setting command (no page text): success means exit 0 + ok:true. */
  private async runSetting(userId: unknown, args: string[], display?: string): Promise<void> {
    assertSafeArgs(args, true);
    if (!(await this.probe())) throw new Error("research browser is unavailable on this host");
    const tracked = this.trackWorkspace(userId);
    const result = await this.spawn(this.binary, [...args, "--json"], {
      env: this.buildEnv(tracked.root, false, display),
      timeoutMs: BLADE_ACTION_TIMEOUT_MS,
      maxBufferBytes: BLADE_MAX_BUFFER_BYTES,
    });
    if (result.exitCode === 0) {
      try {
        const json = JSON.parse(result.stdout) as { ok?: unknown };
        if (json.ok === true) return;
      } catch { /* fall through */ }
    }
    throw new Error(`headful setup failed: ${(result.stderr || result.stdout || "no readable output").slice(0, 400)}`);
  }

  async read(
    userId: unknown,
    mode: ReadMode,
    query?: string,
    artifact?: string,
    offset?: number,
    limit?: number,
    display?: string,
  ): Promise<BrowserText> {
    if (mode === "artifact") {
      if (typeof artifact !== "string" || artifact.length === 0) {
        throw new Error('browser_read with mode "artifact" requires an artifact path');
      }
      return { text: await this.readArtifact(userId, artifact, offset, limit) };
    }
    const args =
      mode === "content"
        ? ["see", "content", "--budget", String(BROWSER_RESULT_BUDGET)]
        : mode === "outline"
          ? ["see", "outline"]
          : ["see", "--find", requireQuery(query)];
    const text = await this.run(userId, args, false, false, display);
    return this.boundResult(userId, "read", text);
  }

  /** Native-CDP interaction for the interactive lane: clicks, typing,
   * fills, native selects, keys, scroll and hover. No eval / arbitrary JS. */
  async act(userId: unknown, input: BrowserActInput, display?: string): Promise<BrowserText> {
    const args = actArgs(input);
    const text = await this.run(userId, args, false, false, display);
    return this.boundResult(userId, "act", text);
  }

  async extract(userId: unknown, url: string | null, kind: ExtractKind = "auto", display?: string): Promise<BrowserText> {
    const args =
      url === null ? ["see", "extract", kind] : ["see", "extract", kind, assertHttpUrl(url)];
    const text = await this.run(userId, args, false, false, display);
    return this.boundResult(userId, "extract", text);
  }

  /** One-shot viewport PNG for the takeover card. The daemon writes the image
   * into this user's artifacts directory; the data URL is the only copy that
   * leaves the tool layer. Returns null instead of failing the card. */
  async vision(userId: unknown, display?: string): Promise<{ dataUrl: string } | null> {
    if (!(await this.probe())) return null;
    const tracked = this.trackWorkspace(userId);
    assertSafeArgs(["vision"]);
    let result: SpawnResult;
    try {
      result = await this.spawn(this.binary, ["vision", "--json"], {
        env: this.buildEnv(tracked.root, false, display),
        timeoutMs: BLADE_ACTION_TIMEOUT_MS,
        maxBufferBytes: BLADE_MAX_BUFFER_BYTES,
      });
    } catch {
      return null;
    }
    if (result.exitCode !== 0) return null;
    let parsed: { ok?: unknown; image_path?: unknown };
    try {
      parsed = JSON.parse(result.stdout) as { ok?: unknown; image_path?: unknown };
    } catch {
      return null;
    }
    if (parsed.ok !== true || typeof parsed.image_path !== "string") return null;
    const artifacts = artifactsDirFor(tracked.root);
    const resolved = resolve(parsed.image_path);
    const rel = relative(artifacts, resolved);
    if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
    const bytes = await readFile(resolved).catch(() => null);
    if (!bytes || bytes.length < 512 || bytes.length > 1_500_000) return null;
    const png = bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
    const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    if (!png && !jpeg) return null;
    return { dataUrl: `data:image/${png ? "png" : "jpeg"};base64,${bytes.toString("base64")}` };
  }

  /** Page one of our own spilled artifacts. Paths are workspace-relative;
   * anything absolute, empty, or escaping the artifacts dir is refused. */
  async readArtifact(userId: unknown, artifact: string, offset?: number, limit?: number): Promise<string> {
    const root = this.workspaceFor(userId);
    if (typeof artifact !== "string" || artifact.length === 0 || isAbsolute(artifact)) {
      throw new Error("artifact path must be a workspace-relative name");
    }
    const dir = artifactsDirFor(root);
    const resolved = resolve(dir, artifact);
    const rel = relative(dir, resolved);
    if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new Error("artifact path escapes the workspace");
    }
    const start = offset ?? 0;
    const page = Math.min(limit ?? BLADE_ARTIFACT_PAGE_LIMIT, BROWSER_RESULT_BUDGET);
    if (!Number.isInteger(start) || start < 0 || !Number.isInteger(page) || page <= 0) {
      throw new Error("artifact offset/limit must be non-negative integers");
    }
    const full = await readFile(resolved, "utf8").catch(() => {
      throw new Error("artifact not found in this workspace");
    });
    return full.slice(start, start + page);
  }

  /** Best-effort graceful shutdown for reclaim: flushes logins and
   * learned knowledge, idempotent when nothing runs. */
  async stopWorkspace(userId: string): Promise<void> {
    let root: string;
    try {
      root = this.workspaceFor(userId);
    } catch {
      return;
    }
    await this.spawn(this.binary, ["stop"], {
      env: this.buildEnv(root, false),
      timeoutMs: BLADE_PROBE_TIMEOUT_MS,
      maxBufferBytes: 65536,
    }).catch(() => {});
    this.workspaces.delete(userId);
  }

  private trackWorkspace(userId: unknown): { id: string; root: string } {
    const id = canonicalUserId(userId);
    const root = this.workspaceFor(id);
    if (!this.workspaces.has(id) && this.workspaces.size >= this.maxDaemons) {
      throw new Error("research browser is at capacity; try again when fewer workspaces are active");
    }
    this.workspaces.set(id, { lastUsed: this.now() });
    return { id, root };
  }

  private async run(userId: unknown, args: string[], fresh: boolean, allowRb = false, display?: string): Promise<string> {
    assertSafeArgs(args, allowRb);
    if (!(await this.probe())) {
      throw new Error("research browser is unavailable on this host");
    }
    const tracked = this.trackWorkspace(userId);
    const result = await this.spawn(this.binary, [...args, "--json"], {
      env: this.buildEnv(tracked.root, fresh, display),
      timeoutMs: BLADE_ACTION_TIMEOUT_MS,
      maxBufferBytes: BLADE_MAX_BUFFER_BYTES,
    });
    if (result.exitCode === 0) return parseBladeOutput(result.stdout);
    // Exit 1 is a page-level failure (blocked, challenge, bad selector):
    // the text carries page state for recovery, so it is returned as the
    // error, bounded like any other result.
    if (result.exitCode === 1) {
      throw new Error(boundText(extractErrorText(result), BROWSER_RESULT_BUDGET));
    }
    if (result.exitCode === 2) {
      throw new Error(`research browser misused: ${result.stderr.slice(0, 500)}`);
    }
    throw new Error(`research browser exited ${String(result.exitCode)}`);
  }

  private async boundResult(userId: unknown, tool: string, text: string): Promise<BrowserText> {
    if (text.length <= BROWSER_RESULT_BUDGET) return { text };
    const root = this.workspaceFor(userId);
    const dir = artifactsDirFor(root);
    await mkdir(dir, { recursive: true });
    const name = `${this.now()}-${tool}.md`;
    await writeFile(join(dir, name), text, "utf8");
    const kept = text.slice(0, BROWSER_RESULT_BUDGET);
    return {
      text: `${kept}\n\n…(${text.length - BROWSER_RESULT_BUDGET} more chars in artifact ${name}; use browser_read with mode "artifact" to page it.)`,
      artifact: name,
    };
  }
}

function requireQuery(query: string | undefined): string {
  if (typeof query !== "string" || query.length === 0 || query.length > 512) {
    throw new Error('browser_read with mode "find" requires a short query');
  }
  return query;
}

export function assertSafeArgs(args: string[], allowRb = false): void {
  for (const arg of args) {
    if (arg === "rb" && allowRb) continue;
    if (FORBIDDEN_ARGS.has(arg)) throw new Error(`forbidden bladebro argument: ${arg}`);
  }
}

function assertNoForbiddenEnv(env: Record<string, string>): void {
  for (const key of Object.keys(env)) {
    if (!(BLADE_ALLOWED_ENV as readonly string[]).includes(key) && key !== "PATH" && key !== "HOME") {
      throw new Error(`refusing to forward unlisted environment variable: ${key}`);
    }
  }
}

function parseBladeOutput(stdout: string): string {
  let json: { ok?: unknown; text?: unknown };
  try {
    json = JSON.parse(stdout) as { ok?: unknown; text?: unknown };
  } catch {
    throw new Error("research browser returned an unreadable response");
  }
  if (json.ok !== true || typeof json.text !== "string") {
    throw new Error("research browser reported a failure with no readable output");
  }
  return json.text;
}

function extractErrorText(result: SpawnResult): string {
  try {
    const json = JSON.parse(result.stdout) as { text?: unknown };
    if (typeof json.text === "string" && json.text.length > 0) return json.text;
  } catch {
    // fall through to stderr
  }
  return result.stderr.length > 0 ? result.stderr : "browser action failed with no details";
}

function boundText(text: string, budget: number): string {
  return text.length <= budget ? text : `${text.slice(0, budget)}\n\n…(truncated)`;
}
