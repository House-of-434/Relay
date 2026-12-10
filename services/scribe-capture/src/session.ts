import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join as joinPath } from "node:path";
import { fileURLToPath } from "node:url";
import { type BrowserContext, type Page } from "playwright";

import type { WorkerConfig } from "./config.js";
import { CAPTURE_INIT_SCRIPT } from "./capture-init.js";
import { AVATAR_INIT_SCRIPT } from "./avatar-init.js";
import { AvatarReactor, gestureForText } from "./avatar.js";
import { TEAMS_HINTS_SCRIPT } from "./teams-hints.js";
import { attributeSegment, splitAtTransitions, type HintInterval } from "./teams-attribution.js";
import { REMOTE_AUDIO_HOOK } from "./vexa-remote-audio-hook.js";
import { IngestClient, IngestConflictError } from "./ingest-client.js";
import { SegmentSpool } from "./spool.js";
import { HttpSttClient, float32ToPcm16, pcm16ToWav } from "./stt-client.js";
import { toSegment, type GmeetSegmentLike } from "./gmeet-segment.js";
import { hostAllowed, meetingUrlKey, nativeIdFor, redactMeetingUrlSecrets } from "./urls.js";
import { describeJoinFailure } from "./errors.js";
import { createNavigationGuard } from "./navigation-guard.js";
import { sharedBrowserContext } from "./shared-browser.js";
import { WORKER_BOOT_ID } from "./boot.js";
import type { CaptureStatus, JoinController, JoinDescriptor, JoinOutcome, MeetingRow, Segment, StatusOutcome } from "./types.js";

interface GmeetPipeline {
  feedAudio(channel: number, glowName: string | undefined, pcm: Float32Array, ts: number): void;
  flush(): Promise<void>;
  dispose(): Promise<void>;
}
interface VexaGmeetModule {
  createGmeetPipeline(opts: {
    transcribe: (
      pcm: Float32Array,
      prompt?: string,
    ) => Promise<{ text: string; language?: string; segments?: Array<{ start: number; end: number; text: string }> }>;
    sink: { segment: (s: GmeetSegmentLike) => void; draft?: (s: GmeetSegmentLike) => void; finalize: () => void | Promise<void> };
    unknownLabel?: string;
    config?: { minAudioDuration?: number; submitInterval?: number; idleTimeoutSec?: number };
    onError?: (e: unknown) => void;
  }): GmeetPipeline;
}
let vexaGmeetCache: VexaGmeetModule | null = null;
/** Vendored per-channel Meet pipeline, loaded lazily so third-party code stays
 *  out of our typecheck (mirrors loadVexaJoin). */
async function loadGmeetPipeline(): Promise<VexaGmeetModule> {
  if (vexaGmeetCache) return vexaGmeetCache;
  const here = dirname(fileURLToPath(import.meta.url));
  const spec = joinPath(here, "../../../third_party/vexa-capture/core/meetings/modules/gmeet-pipeline/src/index.js");
  vexaGmeetCache = (await import(spec)) as unknown as VexaGmeetModule;
  return vexaGmeetCache;
}



/** The vendored Vexa join layer. Loaded lazily with a computed specifier so it
 * is not pulled into our typecheck (it is third-party code) while still
 * resolving at runtime through tsx. */
interface VexaJoin {
  joinMeeting: (page: unknown, opts: Record<string, unknown>) => Promise<{ admitted: boolean }>;
  leaveGoogleMeet: (page: unknown) => Promise<void>;
  leaveMicrosoftTeams: (page: unknown) => Promise<void>;
  leaveZoomMeeting: (page: unknown) => Promise<void>;
  getJoinBrowserArgs: () => string[];
}
let vexaJoinCache: VexaJoin | null = null;
async function loadVexaJoin(): Promise<VexaJoin> {
  if (vexaJoinCache) return vexaJoinCache;
  const here = dirname(fileURLToPath(import.meta.url));
  const spec = joinPath(here, "../../../third_party/vexa-capture/core/meetings/modules/join/src/index.js");
  vexaJoinCache = (await import(spec)) as unknown as VexaJoin;
  return vexaJoinCache;
}

const VEXA_SCREENSHOT_DIR = "/app/storage/screenshots";

/** Page-side API name for a per-channel lane (installed by its capture bundle). */
function laneApi(lane: "gmeet" | "zoom"): "__scribeGmeet" | "__scribeZoom" {
  return lane === "zoom" ? "__scribeZoom" : "__scribeGmeet";
}

/** Per-channel Meet lane bundle (built by scripts/build-capture.mjs). */
const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_GMEET_BUNDLE = joinPath(HERE, "../dist/gmeet-capture.bundle.js");
/** Per-track Zoom lane bundle (built by scripts/build-capture.mjs). */
const DEFAULT_ZOOM_BUNDLE = joinPath(HERE, "../dist/zoom-capture.bundle.js");
/** 3D avatar bundle (built by scripts/build-capture.mjs). */
const DEFAULT_AVATAR3D_BUNDLE = joinPath(HERE, "../dist/avatar3d.bundle.js");

interface ProbeFrame {
  t: number;
  channel: number;
  name: string | null;
  energy: number;
}

/** Derive per-channel name-bind transitions from the frame stream (the vendored
 *  binder emits no events; the resolved name per channel IS the binding). */
function discoverBindTransitions(
  frames: ProbeFrame[],
): Array<{ t: number; channel: number; from: string | null; to: string | null }> {
  const last = new Map<number, string | null>();
  const out: Array<{ t: number; channel: number; from: string | null; to: string | null }> = [];
  for (const f of frames) {
    if (!last.has(f.channel)) {
      last.set(f.channel, f.name);
      if (f.name) out.push({ t: f.t, channel: f.channel, from: null, to: f.name });
      continue;
    }
    const prev = last.get(f.channel) ?? null;
    if (prev !== f.name) {
      out.push({ t: f.t, channel: f.channel, from: prev, to: f.name });
      last.set(f.channel, f.name);
    }
  }
  return out;
}

/** Leave using the platform's own flow. */
async function leaveFor(page: Page, platform: string): Promise<void> {
  const vexa = await loadVexaJoin();
  if (platform === "teams") return vexa.leaveMicrosoftTeams(page);
  if (platform === "zoom") return vexa.leaveZoomMeeting(page);
  return vexa.leaveGoogleMeet(page);
}

/** Voice-idle end decision. A meeting with no remote voice is over whether
 * or not tiles agree: leave after VOICE_IDLE_MS of silence once speech was
 * heard, or after FIRST_VOICE_TIMEOUT_MS with nothing ever heard (covers
 * waiting for others who never arrive). Pure logic over timestamps — no
 * browser needed, fully unit-testable. maxMeetingMs remains the hard
 * backstop; the mixed lane keeps maxMeetingMs only (no per-frame energy —
 * only the per-channel gmeet and zoom lanes feed it). */
export function voiceIdleExpired(args: {
  captureStartMs: number;
  firstVoiceAt: number | null;
  lastVoiceAt: number | null;
  now: number;
}): boolean {
  const { captureStartMs, firstVoiceAt, lastVoiceAt, now } = args;
  if (firstVoiceAt === null) {
    return now - captureStartMs >= FIRST_VOICE_TIMEOUT_MS;
  }
  return lastVoiceAt !== null && now - lastVoiceAt >= VOICE_IDLE_MS;
}

/** Leave after 3 minutes without remote voice; 5 minutes without ever
 * hearing any (a room that never produces a single frame never will). */
export function wallClockDurationSeconds(platform: string, captureStartMs: number, nowMs: number): number | null {
  if (platform === "teams" || captureStartMs <= 0) return null;
  return (nowMs - captureStartMs) / 1000;
}
const VOICE_IDLE_MS = 3 * 60_000;
const FIRST_VOICE_TIMEOUT_MS = 5 * 60_000;
/** Remote-audio energy floor mirroring the capture bundle's silence gate:
 * frames above this prove someone is transmitting. */
const REMOTE_AUDIO_ENERGY = 0.005;

class MeetSession {
  status: CaptureStatus = "joining";
  captureStartedAt: string | null = null;
  error: string | null = null;
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  private stopped = false;
  private seq = 0;
  private lastEnd = 0;
  private readonly spool: SegmentSpool;
  private readonly stt: HttpSttClient;
  private readonly ingest: IngestClient;
  private gmeet: GmeetPipeline | null = null;
  /** Silent avatar reactions; null unless avatar mode is on for Meet. */
  private readonly avatar: AvatarReactor | null;
  /** `<speaker_key>:<start>|<gesture>` of the last fired reaction. A growing
   *  draft re-publishes the same segment every few seconds; without this the
   *  same gesture re-fires on every draft until the segment confirms. */
  private lastAvatarKey: string | null = null;
  /** Resolved by requestStop(); raced against the admission wait so stopping
   *  during joining releases the room slot immediately instead of after the
   *  waiting-room timeout. */
  private readonly stopSignal: Promise<void>;
  private stopResolve: (() => void) | null = null;
  /** Capture-loop tick counter for throttled diagnostics (3D FPS sampling). */
  private loopTick = 0;
  private captureStartMs = 0;
  /** First and last time a remote frame carried above-silence energy. Drives
   * voice-idle end: the clock starts at first voice; 3 quiet minutes after
   * the last voice ends, and 5 minutes with no voice at all also ends
   * (waiting room that never fills). */
  private firstVoiceAt: number | null = null;
  private lastRemoteAudioAt: number | null = null;
  private probeFrames: ProbeFrame[] = [];
  private probeSegments: Segment[] = [];
  private probeTiles: Array<Record<string, unknown>> = [];
  private probePath: string | null = null;
  private probeStreams = 0;
  private probeDomStart: unknown = null;
  private probeDomEnd: unknown = null;

  constructor(private readonly descriptor: JoinDescriptor, private readonly config: WorkerConfig) {
    this.spool = new SegmentSpool(config.flushSegments, config.flushMs, Date.now());
    this.stt = new HttpSttClient({ baseUrl: config.sttUrl });
    this.ingest = new IngestClient({ url: config.ingestUrl, capability: config.ingestCapability });
    this.avatar = config.avatar && descriptor.platform === "google_meet"
      ? new AvatarReactor({ cooldownMs: config.avatarCooldownMs })
      : null;
    this.stopSignal = new Promise<void>((resolve) => { this.stopResolve = resolve; });
  }

  private meetingRow(status: CaptureStatus, extra: Partial<MeetingRow> = {}): MeetingRow {
    const d = this.descriptor;
    return {
      platform: d.platform,
      instance_id: d.instance_id,
      calendar_event_id: d.calendar_event_id ?? null,
      native_id: nativeIdFor(d.platform, d.meeting_url),
      title: d.title ?? null,
      scheduled_start: d.scheduled_start ?? null,
      scheduled_end: d.scheduled_end ?? null,
      actual_start: this.captureStartedAt,
      actual_end: null,
      status,
      error: this.error,
      organizer_email: d.organizer_email ?? null,
      invited_by: d.invited_by ?? null,
      organizer_user_id: d.organizer_user_id ?? null,
      invitees: d.invitees ?? [],
      segment_count: this.spool.added,
      duration_seconds: this.lastEnd > 0 ? this.lastEnd : null,
      ...extra,
    };
  }

  private async flush(force: boolean, status: CaptureStatus): Promise<void> {
    const due = force || this.spool.shouldFlush(Date.now());
    if (!due) return;
    const segments = this.spool.drain(Date.now());
    if (segments.length === 0 && !force) return;
    // GATE probe writes no rows: the store contract is already proven, and the
    // probe must not depend on a deployed ingest route.
    if (this.config.gmeetProbe) return;
    try {
      await this.ingest.post(this.meetingRow(status), segments);
    } catch (e) {
      if (e instanceof IngestConflictError) {
        this.status = "skipped";
        this.error = "live meeting conflict";
        this.stopped = true;
        return;
      }
      throw e;
    }
  }

  async run(): Promise<void> {
    try {
      mkdirSync(VEXA_SCREENSHOT_DIR, { recursive: true });
    } catch { /* image provides it; best-effort here */ }

    try {
      const { getJoinBrowserArgs } = await loadVexaJoin();
      const args = getJoinBrowserArgs().filter((a) => a !== "--incognito");
      // Navigation guard first: resolves + validates the meeting host. A
      // violation fails the join here, before any browser exists — never
      // after navigation starts.
      const guard = await createNavigationGuard({
        meetingUrl: this.descriptor.meeting_url,
        log: (message) => console.log(message),
      });
      // One persistent context per worker process: the signed-in profile is
      // single-instance, so a second launchPersistentContext fails on the
      // profile lock. Every capture takes its own tab instead (verified
      // live: one account can sit in two meetings in two tabs).
      this.context = await sharedBrowserContext({
        profileDir: this.config.profileDir,
        headless: this.config.headless,
        args: [...args, "--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu",
          // Headless Chrome has zero media engagement, so programmatic play()
          // on the hook's mirrored <audio> elements is autoplay-blocked without
          // this — the mirrors stay paused, findMedia skips them, and the tap
          // hears digital silence while the room has audio. (Diagnosed live
          // 2026-10-16: frames flowed, every window below the silence gate.)
          "--autoplay-policy=no-user-gesture-required"],
        locale: "en-US",
      });
      // Fresh tab per capture; never reuse a stray about:blank page.
      this.page = await this.context.newPage();
      // Per-page interception before any navigation: every request —
      // initial page, redirect hops, subresources, iframes, popups — is
      // validated pre-flight, so aborts never contact their destination.
      await guard.install(this.page);
      // Per-channel lanes (Meet, Zoom) tap each participant's own WebRTC track and
      // bind a name; any other mixed fallback stays speaker-unknown. Installed per
      // page (not per context) so two captures on one browser keep their lanes apart.
      const lane: "gmeet" | "zoom" | "mixed" =
        this.descriptor.platform === "google_meet" ? "gmeet"
          : this.descriptor.platform === "zoom" ? "zoom"
            : "mixed";
      if (lane === "gmeet") {
        const bundle = this.config.gmeetBundlePath ?? DEFAULT_GMEET_BUNDLE;
        if (!existsSync(bundle)) {
          throw new Error(`gmeet capture bundle missing at ${bundle} — run: pnpm --filter @relay/scribe-capture build:capture`);
        }
        await this.page.addInitScript({ content: REMOTE_AUDIO_HOOK });
        // Config before bundle: the bundle reads it synchronously at IIFE evaluation.
        await this.page.addInitScript({
          content: `window.__scribeGmeetConfig = ${JSON.stringify({
            selfName: this.config.selfName,
            maxStreams: this.config.maxStreams,
            debug: false,
          })};`,
        });
        await this.page.addInitScript({ path: bundle });
      } else if (lane === "zoom") {
        const bundle = this.config.zoomBundlePath ?? DEFAULT_ZOOM_BUNDLE;
        if (!existsSync(bundle)) {
          throw new Error(`zoom capture bundle missing at ${bundle} — run: pnpm --filter @relay/scribe-capture build:capture`);
        }
        await this.page.addInitScript({ content: REMOTE_AUDIO_HOOK });
        // Config before bundle: the bundle reads it synchronously at IIFE evaluation.
        await this.page.addInitScript({
          content: `window.__scribeZoomConfig = ${JSON.stringify({
            selfName: this.config.selfName,
            maxStreams: this.config.maxStreams,
            debug: false,
          })};`,
        });
        await this.page.addInitScript({ path: bundle });
      } else {
        // The mixed lane is Teams only (Platform is a closed union), so the tap
        // and the speaking-tile observer are installed together.
        await this.page.addInitScript({ content: CAPTURE_INIT_SCRIPT });
        {
          // Teams has one mixed track, so attribution comes from the page's
          // speaking-tile observer, stamped on the tap's clock. Observing only:
          // the PCM path above is unchanged.
          await this.page.addInitScript({
            content: `window.__scribeTeamsHintsConfig = ${JSON.stringify({ selfName: this.config.selfName })};`,
          });
          await this.page.addInitScript({ content: TEAMS_HINTS_SCRIPT });
        }
      }

      // Avatar mode: canvas-as-camera + the in-page face API, installed before
      // any page script so the lobby preview and the in-call camera both get it.
      // 3D mode swaps the renderer behind the same __relayAvatar surface.
      if (this.avatar) {
        if (this.config.avatar3d) {
          if (!existsSync(DEFAULT_AVATAR3D_BUNDLE)) {
            throw new Error(`avatar3d bundle missing at ${DEFAULT_AVATAR3D_BUNDLE} — run: pnpm --filter @relay/scribe-capture build:capture`);
          }
          // Config BEFORE bundle: the bundle reads it synchronously at load.
          await this.page.addInitScript({
            content: `window.__relayAvatar3dConfig = ${JSON.stringify({
              width: this.config.avatarWidth,
              height: this.config.avatarHeight,
              fps: this.config.avatarFps,
              adaptive: this.config.avatarAdaptive,
              forceFail: this.config.avatar3dForceFail,
            })};`,
          });
          await this.page.addInitScript({ path: DEFAULT_AVATAR3D_BUNDLE });
          // Pre-register the 2D fallback script text for ensureAvatarRenderer.
          // It is NOT executed on load (the 3D surface exists); the worker
          // re-runs it only when the 3D probe fails. addScriptTag at runtime
          // is rejected by Meet's CSP, hence the stored string.
          await this.page.addInitScript({
            content: `window.__relayAvatar2dScript = ${JSON.stringify(AVATAR_INIT_SCRIPT)};`,
          });
        } else {
          await this.page.addInitScript({ content: AVATAR_INIT_SCRIPT });
        }
      }

      this.status = "joining";
      const { joinMeeting } = await loadVexaJoin();
      const joinPromise = joinMeeting(this.page, {
        meetingUrl: this.descriptor.meeting_url,
        platform: this.descriptor.platform,
        botName: "Relay Scribe",
        passcode: this.descriptor.passcode,
        // Join with the persistent (signed-in) profile. Meet needs it (relay@
        // Google session); Zoom is tried authenticated too — its anti-bot wall
        // asks a guest to "sign in to join", so a signed-in web client may pass.
        authenticated: this.descriptor.platform === "google_meet" || this.descriptor.platform === "zoom",
        waitingRoomTimeoutMs: 600_000,
      });
      // Stop must cancel admission: the vendored polling loop has no cancel
      // seam and would otherwise hold the room slot for the full timeout.
      // Racing loses the wait; finalize() then closes the page, which makes
      // the orphaned join reject into the void (caught below).
      const result = await raceWithStop(joinPromise, this.stopSignal);
      if (result === null) {
        joinPromise.catch(() => { /* page closing under it; expected */ });
        console.log(`scribe: ${this.descriptor.instance_id} stop during admission; leaving`);
        await this.finalize("partial");
        return;
      }
      if (!result.admitted) {
        this.status = "awaiting_admission";
        this.error = "not admitted within the waiting-room timeout";
        await this.finalize("failed");
        return;
      }

      // Time zero is the start of capture.
      this.captureStartedAt = new Date().toISOString();
      this.captureStartMs = Date.now();
      this.status = "active";
      if (this.descriptor.platform === "teams") {
        try {
          await this.page.evaluate(() => {
            (window as any).__scribePcm?.reset?.();
            (window as any).__scribeTeamsHints?.reset?.();
          });
        } catch { /* best effort: clocks start at first sample anyway */ }
      }

      if (!this.config.gmeetProbe) await this.ingest.post(this.meetingRow("active"), []);

      if (lane !== "mixed") {
        await this.channelStart(laneApi(lane));
        if (lane === "gmeet" && this.config.gmeetProbe) await this.probeStart();
      }
      // After the capture lane is running: show the avatar if the in-call
      // camera control is available. Cosmetic, so a failure is logged only.
      // 3D failure (WebGL/GLB/init) falls back to the 2D face BEFORE the
      // camera click, so Meet's first getUserMedia hits the working renderer.
      if (this.avatar) {
        if (this.config.avatar3d) await this.ensureAvatarRenderer();
        await this.enableAvatarCamera();
      }

      const deadline = Date.now() + this.config.maxMeetingMs;
      let endedIdle = false;
      let idleFinalStatus: CaptureStatus = "completed";
      while (!this.stopped && Date.now() < deadline) {
        // 2s drain cadence (was 6s): the drain is most of the reaction lag, and
        // downstream spool/pipeline work is already gated on its own timers.
        await new Promise((r) => setTimeout(r, 2000));
        if (this.stopped) break;
        if (lane !== "mixed") await this.channelFeedOnce(laneApi(lane));
        else await this.captureTeamsOnce();
        await this.flush(false, "active");
        this.loopTick += 1;
        if (this.loopTick % 15 === 0 && this.avatar && this.config.avatar3d) void this.sampleAvatarFps();
        if (lane === "gmeet" && this.config.gmeetProbe) await this.probeTick();
        // Voice-idle end (per-channel gmeet and zoom lanes; not mixed): no remote voice for 3 minutes means
        // the meeting is over whether or not tiles agree; 5 minutes without
        // ever hearing any covers a room that never fills. maxMeetingMs
        // remains the hard backstop. The idle reason is written to error so
        // the row explains why it ended; status stays completed when any
        // segment landed, else partial.
        if (lane !== "mixed" && this.status === "active" && voiceIdleExpired({
          captureStartMs: this.captureStartMs,
          firstVoiceAt: this.firstVoiceAt,
          lastVoiceAt: this.lastRemoteAudioAt,
          now: Date.now(),
        })) {
          const reason = this.firstVoiceAt
            ? `voice-idle: no speech for 3m after last voice (${new Date(this.lastRemoteAudioAt!).toISOString()})`
            : "voice-idle: no voice heard within 5m of joining";
          console.log(`scribe: ${this.descriptor.instance_id} ${reason}; leaving`);
          this.error = reason;
          idleFinalStatus = this.spool.added > 0 ? "completed" : "partial";
          endedIdle = true;
          break;
        }
      }
      if (this.page && this.descriptor.platform === "teams") {
        try {
          await this.captureTeamsOnce();
        } catch { /* tail drain is best-effort; leaving still runs */ }
      }
      await this.finalize(this.current === "skipped" ? "skipped" : endedIdle ? idleFinalStatus : this.stopped ? "partial" : "completed");
    } catch (e) {
      this.error = describeJoinFailure(e);
      // Never log full URLs: navigation errors can embed meeting ?pwd=.
      console.error(`scribe: ${this.descriptor.instance_id} failed: ${redactMeetingUrlSecrets(this.error)}`);
      await this.finalize("failed");
    }
  }

  /** Read the field without TS control-flow narrowing it to the last assignment. */
  private get current(): CaptureStatus {
    return this.status;
  }

  /** Teams: one mixed track plus a speaker timeline from the page.
   *
   * Drains the same PCM the other mixed platforms use, then cuts it at confirmed
   * speaker transitions. Each slice is transcribed on its own and attributed from
   * the hints covering that slice's audio-clock range; a slice the hints cannot
   * support stays speaker=null rather than guessing. */
  private async captureTeamsOnce(): Promise<void> {
    if (!this.page) return;
    let drain: { b64: string; count: number; sampleRate: number; fromMs: number; toMs: number };
    try {
      drain = await this.page.evaluate(() => (window as any).__scribePcm.drain());
    } catch {
      return;
    }
    let hints: HintInterval[] = [];
    try {
      hints = await this.page.evaluate(() => (window as any).__scribeTeamsHints?.drain?.() ?? []);
    } catch {
      /* hints are best-effort: audio still transcribes, unattributed */
    }
    if (drain.count < (drain.sampleRate > 0 ? drain.sampleRate : 16_000)) return; // <1s of audio; dropped as not worth an STT call
    const rate = drain.sampleRate > 0 ? drain.sampleRate : 16_000;
    const pcm = Buffer.from(drain.b64, "base64");
    const transitions = hints
      .filter((h) => h.fromMs > drain.fromMs && h.fromMs < drain.toMs)
      .map((h) => h.fromMs);
    const slices = splitAtTransitions(
      { fromMs: drain.fromMs, toMs: drain.toMs, count: drain.count, sampleRate: rate },
      transitions,
    );

    for (const slice of slices) {
      const bytes = pcm.subarray(slice.startSample * 2, slice.endSample * 2);
      if (bytes.length < rate) continue; // <0.5s after a split; dropped as not worth a call
      let text = "";
      try {
        const out = await this.stt.transcribe(pcm16ToWav(bytes, rate));
        text = out.text.trim();
      } catch (e) {
        this.error = e instanceof Error ? e.message.slice(0, 200) : "stt error";
        return;
      }
      if (!text) continue;
      this.seq += 1;
      const startSeconds = Math.max(0, (slice.fromMs - this.captureStartMs) / 1000);
      const endSeconds = Math.max(startSeconds, (slice.toMs - this.captureStartMs) / 1000);
      this.spool.add({
        segment_key: `teams:${this.seq}`,
        speaker: attributeSegment(hints, slice.fromMs, slice.toMs).speaker,
        start_seconds: Number(startSeconds.toFixed(2)),
        end_seconds: Number(endSeconds.toFixed(2)),
        text,
        language: "en",
      });
      this.lastEnd = endSeconds;
    }
  }

  // ── Per-channel Meet lane (vendored gmeet-pipeline) ──

  private async channelStart(api: string): Promise<void> {
    if (!this.page) return;
    const mod = await loadGmeetPipeline();
    const captureStartSec = this.captureStartMs / 1000;
    const transcribe = async (
      pcm: Float32Array,
    ): Promise<{ text: string; language?: string; segments?: Array<{ start: number; end: number; text: string }> }> => {
      const out = await this.stt.transcribe(pcm16ToWav(float32ToPcm16(pcm)));
      const text = out.text.trim();
      const dur = out.audio_seconds ?? pcm.length / 16_000;
      return { text, language: "en", segments: text ? [{ start: 0, end: dur, text }] : [] };
    };
    const sink = {
      segment: (s: GmeetSegmentLike): void => {
        const seg = toSegment(s, captureStartSec);
        this.spool.add(seg);
        if (this.config.gmeetProbe) this.probeSegments.push(seg);
        this.reactToSegment(seg.text, `${s.speaker_key ?? ""}:${s.start}`, s.end, "confirmed");
      },
      draft: (s: GmeetSegmentLike): void => {
        // Drafts are reacting-only: never persisted (confirmed segments are the
        // record). A draft publishes seconds before confirmation, which is most
        // of the perceived reaction lag; the reactor cooldown absorbs repeats
        // as the draft text grows.
        this.reactToSegment(s.text, `${s.speaker_key ?? ""}:${s.start}`, s.end, "draft");
      },
      finalize: (): void => {
        /* no-op */
      },
    };
    this.gmeet = mod.createGmeetPipeline({
      transcribe,
      sink,
      // Avatar mode only: submit short phrases immediately and close turns
      // after 3s of quiet instead of the transcript defaults (2s min audio,
      // 2s submit cadence, 15s idle). Measured lag went 17s -> ~3-4s; normal
      // captures keep the defaults untouched.
      ...(this.avatar ? { config: { minAudioDuration: 0.8, submitInterval: 1, idleTimeoutSec: 3 } } : {}),
      onError: (e: unknown) => {
        this.error = (e instanceof Error ? e.message : "gmeet pipeline error").slice(0, 200);
      },
    });
    await this.page.evaluate(async (a) => {
      await (window as any)[a]?.start?.();
    }, api);
  }

  private async channelFeedOnce(api: string): Promise<void> {
    if (!this.page || !this.gmeet) return;
    let frames: Array<{ channel: number; name: string | null; energy: number; ts: number; pcm?: number[] }>;
    try {
      frames = await this.page.evaluate((a) => (window as any)[a]?.drain?.(true) ?? [], api);
    } catch {
      return;
    }
    for (const f of frames) {
      if (typeof f.energy === "number" && f.energy > REMOTE_AUDIO_ENERGY) {
        const at = Date.now();
        if (this.firstVoiceAt === null) this.firstVoiceAt = at;
        this.lastRemoteAudioAt = at;
      }
      if (!f.pcm) continue;
      this.gmeet.feedAudio(f.channel, f.name ?? undefined, Float32Array.from(f.pcm), f.ts);
      if (this.config.gmeetProbe) {
        this.probeFrames.push({
          t: Number(((f.ts - this.captureStartMs) / 1000).toFixed(2)),
          channel: f.channel,
          name: f.name,
          energy: f.energy,
        });
      }
    }
  }

  // ── Silent avatar (Meet) ──

  /** Probe the 3D renderer before turning the camera on: if the injected
   *  bundle failed (WebGL unavailable, GLB/init throw), install the 2D face
   *  instead. Both scripts are pre-registered as init scripts BEFORE
   *  navigation — page CSP rejects later inline injection (addScriptTag) in
   *  Meet — and the 2D entry stays inert unless the 3D surface is missing
   *  (it checks for an existing __relayAvatar). */
  private async ensureAvatarRenderer(): Promise<void> {
    if (!this.page) return;
    try {
      const ok = await this.page.evaluate(() => {
        const a = (window as any).__relayAvatar;
        return typeof a?.play === "function" && a.state?.() !== "failed";
      });
      if (ok) return;
      console.log(`scribe: ${this.descriptor.instance_id} avatar3d unavailable; falling back to 2D`);
      await this.page.evaluate(() => {
        delete (window as any).__relayAvatar;
        // Re-run the pre-registered 2D fallback script (installed before
        // navigation as __relayAvatar2dScript).
        const s = document.createElement("script");
        s.textContent = (window as any).__relayAvatar2dScript ?? "";
        document.documentElement.appendChild(s);
        s.remove();
      });
    } catch {
      // CSP may reject the inline fallback script in Meet; log and continue
      // camera-off rather than crash capture.
      console.log(`scribe: ${this.descriptor.instance_id} avatar renderer probe failed`);
    }
  }

  /** Periodic 3D render diagnostics (~30s cadence from the capture loop). */
  private async sampleAvatarFps(): Promise<void> {
    if (!this.page) return;
    try {
      const s = await this.page.evaluate(() => (window as any).__relayAvatar?.fpsStats?.() ?? null) as {
        rendered: number; avgIntervalMs: number; maxIntervalMs: number; throttleActive: boolean; mode: string;
      } | null;
      if (!s) return;
      const fps = s.avgIntervalMs > 0 ? Math.round((1000 / s.avgIntervalMs) * 10) / 10 : 0;
      console.log(
        `scribe: ${this.descriptor.instance_id} avatar3d fps=${fps} rendered=${s.rendered} ` +
        `avgMs=${s.avgIntervalMs} maxMs=${s.maxIntervalMs} throttle=${s.throttleActive ? "on" : "off"} mode=${s.mode}`,
      );
    } catch { /* page gone */ }
  }

  /** Turn the in-call camera on so Meet publishes the injected canvas. The
   *  join flow leaves mic and camera off; only the camera is toggled here and
   *  the mic stays muted (the avatar is silent). */
  private async enableAvatarCamera(): Promise<void> {
    if (!this.page) return;
    try {
      const button = this.page.locator('button[aria-label*="Turn on camera"]').first();
      await button.waitFor({ state: "visible", timeout: 8000 });
      await button.click({ timeout: 3000 });
      console.log(`scribe: ${this.descriptor.instance_id} avatar camera on`);
    } catch {
      // Not fatal: capture continues with the camera off.
      console.log(`scribe: ${this.descriptor.instance_id} avatar camera unavailable`);
    }
  }

  /** Fire-and-forget a gesture for a transcript segment (draft or confirmed).
   *  Deduped per segment+gesture so a growing draft fires once. `lagS` is
   *  wall-clock now minus the segment's audio end — the reaction latency we
   *  tune against. Never awaited and never allowed to break capture. */
  private reactToSegment(text: string, segKey: string, segEndEpochSec: number, kind: "draft" | "confirmed"): void {
    if (!this.avatar || !this.page) return;
    const candidate = gestureForText(text);
    if (!candidate) return;
    const dedupeKey = `${segKey}|${candidate}`;
    if (dedupeKey === this.lastAvatarKey) return;
    const gesture = this.avatar.react(text);
    if (!gesture) return;
    this.lastAvatarKey = dedupeKey;
    const lagS = Math.round((Date.now() / 1000 - segEndEpochSec) * 10) / 10;
    console.log(`scribe: ${this.descriptor.instance_id} avatar ${gesture} (${kind}, lag=${lagS}s) <- "${text.trim().slice(0, 80)}"`);
    void this.page
      .evaluate((g) => (window as any).__relayAvatar?.play?.(g), gesture)
      .catch(() => { /* page gone or avatar not installed */ });
  }

  // ── GATE probe artifact (debug; VPS-local, never committed) ──

  private async probeStart(): Promise<void> {
    if (!this.page) return;
    try {
      this.probeDomStart = await this.page.evaluate(() => (window as any).__scribeGmeet?.probeDom?.() ?? null);
    } catch (e) {
      this.error = (e instanceof Error ? `probe start: ${e.message}` : "probe start failed").slice(0, 200);
    }
  }

  private async probeTick(): Promise<void> {
    if (!this.page) return;
    try {
      const state = (await this.page.evaluate(() => (window as any).__scribeGmeet?.state?.() ?? null)) as
        | { path?: string; streams?: number }
        | null;
      if (state?.path) this.probePath = state.path;
      if (typeof state?.streams === "number") this.probeStreams = state.streams;
      const tiles = await this.page.evaluate(() => (window as any).__scribeGmeet?.tiles?.() ?? { tiles: [], labels: {} });
      this.probeTiles.push({ t: Number(((Date.now() - this.captureStartMs) / 1000).toFixed(2)), ...(tiles as object) });
    } catch {
      /* probe logging must never break capture */
    }
  }

  private async probeFinish(): Promise<void> {
    if (!this.page) return;
    try {
      this.probeDomEnd = await this.page.evaluate(() => (window as any).__scribeGmeet?.probeDom?.() ?? null);
    } catch {
      /* best effort */
    }
    this.writeProbeArtifact();
  }

  private writeProbeArtifact(): void {
    try {
      mkdirSync(this.config.probeDir, { recursive: true });
      const artifact = {
        kind: "scribe-gmeet-probe",
        generated_at: new Date().toISOString(),
        instance_id: this.descriptor.instance_id,
        platform: this.descriptor.platform,
        title: this.descriptor.title ?? null,
        capture_start: this.captureStartedAt,
        duration_seconds: this.lastEnd > 0 ? Number(this.lastEnd.toFixed(1)) : null,
        stream_count: this.probeStreams,
        path: this.probePath,
        bind_transitions: discoverBindTransitions(this.probeFrames),
        segments: this.probeSegments,
        tile_snapshots: this.probeTiles,
        dom_start: this.probeDomStart,
        dom_end: this.probeDomEnd,
        frames: this.probeFrames,
      };
      writeFileSync(
        joinPath(this.config.probeDir, `${this.descriptor.instance_id}.json`),
        JSON.stringify(artifact, null, 2),
      );
    } catch (e) {
      this.error = (e instanceof Error ? `probe artifact: ${e.message}` : "probe artifact failed").slice(0, 200);
    }
  }

  private async finalize(status: CaptureStatus): Promise<void> {
    this.status = status;
    const wallClock = wallClockDurationSeconds(this.descriptor.platform, this.captureStartMs, Date.now());
    if (wallClock !== null) {
      this.lastEnd = wallClock;
    }
    try {
      // Flush every open turn through the lane BEFORE the final spool flush, so
      // the meeting's tail is emitted (never lost).
      if (this.gmeet) {
        await this.gmeet.dispose().catch(() => { /* best effort */ });
        this.gmeet = null;
      }
      if (this.page && this.descriptor.platform === "teams") {
        try {
          await this.page.evaluate(() => {
            (window as any).__scribeTeamsHints?.stop?.();
          });
        } catch { /* best effort */ }
      }
      if (this.page && this.descriptor.platform !== "teams") {
        try {
          const api = this.descriptor.platform === "zoom" ? laneApi("zoom") : laneApi("gmeet");
          await this.page.evaluate((a) => {
            (window as any)[a]?.stop?.();
          }, api);
        } catch { /* best effort */ }
      }
      if (this.config.gmeetProbe && this.descriptor.platform === "google_meet") {
        await this.probeFinish();
      }
      if (this.page) {
        try {
          await leaveFor(this.page, this.descriptor.platform);
        } catch { /* best effort */ }
      }
    } finally {
      // Close this capture's tab only. The persistent context is shared by
      // every capture in the worker and outlives any one of them.
      await this.page?.close().catch(() => {});
      this.page = null;
    }
    try {
      await this.flush(true, status);
    } catch (e) {
      this.error = e instanceof Error ? e.message.slice(0, 200) : "final ingest failed";
      this.status = "partial";
    }
  }

  requestStop(): void {
    this.stopped = true;
    this.stopResolve?.();
  }

  outcome(): StatusOutcome {
    return {
      instance_id: this.descriptor.instance_id,
      status: this.status,
      segment_count: this.spool.added,
      capture_started_at: this.captureStartedAt ?? undefined,
      error: this.error ?? undefined,
      worker_boot_id: WORKER_BOOT_ID,
    };
  }

  /** Normalized room identity for cross-instance dedup (see meetingUrlKey). */
  roomKey(): string | null {
    return meetingUrlKey(this.descriptor.platform, this.descriptor.meeting_url);
  }

  /** Live for dedup purposes: states where a browser participant exists or
   * is imminent. Terminal states never block a room. */
  get roomLive(): boolean {
    return this.status === "joining" || this.status === "awaiting_admission" || this.status === "active";
  }
}

/** Race work against a stop signal: resolves to the work value, or null when
 *  stop fired first. Work rejections propagate. Extracted pure for tests; the
 *  session uses it so stopping during admission cancels the wait instead of
 *  holding the room slot until the waiting-room timeout. */
export async function raceWithStop<T>(work: Promise<T>, stop: Promise<void>): Promise<T | null> {
  return Promise.race([work, stop.then(() => null)]);
}

/** Cross-instance room dedup, extracted pure for tests: the live instance for
 * a room key, or null. Terminal instances never block. The caller guarantees
 * check-then-insert runs without an intervening await. */
export function selectRoomDuplicate(
  sessions: Array<{ instanceId: string; live: boolean; urlKey: string | null }>,
  urlKey: string | null,
): string | null {
  if (!urlKey) return null;
  return sessions.find((s) => s.live && s.urlKey === urlKey)?.instanceId ?? null;
}

/** Owns one session per instance_id. join is idempotent by instance_id. */
export class SessionController implements JoinController {
  private readonly sessions = new Map<string, MeetSession>();
  /** One orphan sweep per worker generation, run before the first join: a fresh
   *  process owns zero sessions, so any live row belongs to a dead generation
   *  and holds its room's unique live slot. Reset on failure so a later join
   *  retries once the tool layer is reachable. */
  private reapOnce: Promise<void> | null = null;

  constructor(
    private readonly config: WorkerConfig,
    private readonly injectedIngest?: IngestClient,
  ) {}

  private ingest(): IngestClient {
    return this.injectedIngest ?? new IngestClient({ url: this.config.ingestUrl, capability: this.config.ingestCapability });
  }

  async join(descriptor: JoinDescriptor): Promise<JoinOutcome> {
    await this.reapOrphans();
    const existing = this.sessions.get(descriptor.instance_id);
    if (existing) {
      const s = existing.outcome();
      return { instance_id: s.instance_id, status: s.status, capture_started_at: s.capture_started_at, error: s.error };
    }

    // Reject path: monitor validation failed or we are at capacity — write a
    // failed row without attempting a join.
    let reject = descriptor.reject_reason;
    const live = [...this.sessions.values()].filter((s) => s.status === "joining" || s.status === "awaiting_admission" || s.status === "active").length;
    if (!reject && live >= this.config.maxConcurrent) reject = "at capacity";
    if (!reject && !hostAllowed(descriptor.platform, descriptor.meeting_url)) reject = "meeting host is not an allowed provider domain";
    if (reject) {
      const ingest = this.ingest();
      const row: MeetingRow = {
        platform: descriptor.platform,
        instance_id: descriptor.instance_id,
        title: descriptor.title ?? null,
        scheduled_start: descriptor.scheduled_start ?? null,
        scheduled_end: descriptor.scheduled_end ?? null,
        organizer_email: descriptor.organizer_email ?? null,
        invited_by: descriptor.invited_by ?? null,
        organizer_user_id: descriptor.organizer_user_id ?? null,
        invitees: descriptor.invitees ?? [],
        status: "failed",
        error: reject,
        segment_count: 0,
      };
      await ingest.post(row, []).catch(() => { /* surfaced via status below */ });
      return { instance_id: descriptor.instance_id, status: "failed", error: reject };
    }

    // Cross-instance dedup: at most one LIVE capture per room. A second join
    // for a room that is already joining/admitted/active — same calendar
    // event re-armed, a manual request colliding with a calendar arm, or two
    // manual requests racing — returns duplicate instead of seating a second
    // bot. Terminal sessions never block their room. Check-then-insert runs
    // with no await between, so same-process concurrent joins serialize on
    // the event loop; cross-restart duplicates are the harness's reconcile
    // job (armed intents re-post the same instance_id, which dedupes above).
    const roomOwner = selectRoomDuplicate(
      [...this.sessions.entries()].map(([id, s]) => ({ instanceId: id, live: s.roomLive, urlKey: s.roomKey() })),
      meetingUrlKey(descriptor.platform, descriptor.meeting_url),
    );
    if (roomOwner) {
      return { instance_id: descriptor.instance_id, status: "duplicate", error: `room already captured as ${roomOwner}` };
    }

    const session = new MeetSession(descriptor, this.config);
    this.sessions.set(descriptor.instance_id, session);
    void session.run();
    return { instance_id: descriptor.instance_id, status: session.status };
  }

  /** Sweep orphaned live rows once per process, before the first capture. A
   *  failure is non-fatal (logging only) and clears the memo so a later join
   *  retries: the tool layer may not be reachable yet at container start. */
  private reapOrphans(): Promise<void> {
    if (!this.config.enabled) return Promise.resolve();
    if (!this.reapOnce) {
      this.reapOnce = this.sweepOrphans().catch((error) => {
        this.reapOnce = null;
        console.error(`[relay-scribe] orphan sweep failed: ${error instanceof Error ? error.message : "unknown"}`);
      });
    }
    return this.reapOnce;
  }

  private async sweepOrphans(): Promise<void> {
    const { swept } = await this.ingest().sweep("capture worker restarted; the recording session did not survive");
    if (swept > 0) console.log(`[relay-scribe] reaped ${swept} orphaned live meeting(s) from a previous run`);
  }

  async status(instanceId: string): Promise<StatusOutcome> {
    const session = this.sessions.get(instanceId);
    if (!session) return { instance_id: instanceId, status: "unknown", segment_count: 0, worker_boot_id: WORKER_BOOT_ID };
    return session.outcome();
  }

  async stop(instanceId: string): Promise<JoinOutcome> {
    const session = this.sessions.get(instanceId);
    if (!session) return { instance_id: instanceId, status: "unknown" };
    session.requestStop();
    const s = session.outcome();
    return { instance_id: s.instance_id, status: s.status, capture_started_at: s.capture_started_at, error: s.error };
  }
}
