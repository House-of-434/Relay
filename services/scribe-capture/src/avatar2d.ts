/** Silent 2D avatar: a canvas-drawn face exposed as `window.__relayAvatar`
 *  ({ play, state, stream }) and answered as the camera via getUserMedia.
 *
 *  Shared by two paths:
 *    - 2D mode: avatar2d.entry.ts is injected as an init script.
 *    - 3D mode: the 3D entry calls installAvatar2d() when the persona cannot
 *      be created. Meet's CSP rejects runtime script injection and eval, so
 *      the fallback must be real code in the same bundle — never a string.
 *
 *  Returns the installed surface so a caller can drive it directly.
 */

export const AVATAR_GESTURES_2D = ["listen", "nod", "happy", "surprised", "thinking"] as const;

export interface Avatar2dHandle {
  canvas: HTMLCanvasElement;
  play: (name: string) => void;
  state: () => string;
  stream: () => MediaStreamTrack | null;
}

const W = 640;
const H = 360;
const FPS = 24;

export function installAvatar2d(options: { force?: boolean } = {}): Avatar2dHandle | null {
  if ((window as any).__relayAvatar && !options.force) return null;

  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  const DUR: Record<string, number> = { listen: 900, nod: 900, happy: 1300, surprised: 1100, thinking: 1400 };
  let gesture = "listen";
  let gestureAt = performance.now();

  function play(name: string): void {
    if (!DUR[name]) return;
    gesture = name;
    gestureAt = performance.now();
  }

  let nextBlink = performance.now() + 2200 + Math.random() * 1800;
  let blinkAt = -1;

  function eye(x: number, y: number, open: number, lookX: number, lookY: number): void {
    const ry = 14 * Math.max(0.08, open);
    ctx!.fillStyle = "#0b1220";
    ctx!.beginPath();
    ctx!.ellipse(x, y, 12, ry, 0, 0, Math.PI * 2);
    ctx!.fill();
    if (open > 0.3) {
      ctx!.fillStyle = "rgba(255,255,255,0.92)";
      ctx!.beginPath();
      ctx!.arc(x + lookX + 4, y + lookY - 4, 3.5, 0, Math.PI * 2);
      ctx!.fill();
    }
  }

  function draw(now: number): void {
    const c = ctx!;
    const t = Math.min(1, (now - gestureAt) / (DUR[gesture] || 900));
    const e = Math.sin(Math.PI * t);

    const bob = Math.sin(now / 900) * 3;
    let headX = 0;
    let headY = bob;
    let tilt = 0;
    let eyeOpen = 1;
    let browLift = 0;
    let mouth = 0.4;
    let smile = 0;
    let lookX = 0;
    let lookY = 0;

    if (gesture === "nod") headY += Math.sin(t * Math.PI * 3) * 12 * (1 - t);
    if (gesture === "happy") {
      smile = e;
      headY -= e * 8;
      eyeOpen *= 1 - 0.55 * e;
    }
    if (gesture === "surprised") {
      browLift = e * 10;
      eyeOpen += e * 0.5;
      mouth = 0.4 + e * 0.6;
      headY -= e * 6;
    }
    if (gesture === "thinking") {
      lookX = 7 * e;
      lookY = -5 * e;
      browLift = 4 * e;
      mouth = 0.2;
      tilt = 0.05 * e;
    }
    if (gesture === "listen") {
      tilt = 0.04 * Math.sin(now / 1200);
      mouth = 0.35;
    }

    if (blinkAt < 0 && now > nextBlink) blinkAt = now;
    if (blinkAt >= 0) {
      const bt = (now - blinkAt) / 180;
      if (bt >= 1) {
        blinkAt = -1;
        nextBlink = now + 2200 + Math.random() * 1800;
      } else {
        eyeOpen *= 1 - Math.sin(Math.PI * bt) * 0.92;
      }
    }

    const bg = c.createLinearGradient(0, 0, 0, H);
    bg.addColorStop(0, "#0b1220");
    bg.addColorStop(1, "#123a3a");
    c.fillStyle = bg;
    c.fillRect(0, 0, W, H);

    const halo = c.createRadialGradient(W / 2, H * 0.42, 20, W / 2, H * 0.42, 260);
    halo.addColorStop(0, "rgba(45,212,191,0.18)");
    halo.addColorStop(1, "rgba(45,212,191,0)");
    c.fillStyle = halo;
    c.fillRect(0, 0, W, H);

    c.save();
    c.translate(W / 2, H + 34);
    const body = c.createLinearGradient(0, -160, 0, 40);
    body.addColorStop(0, "#2dd4bf");
    body.addColorStop(1, "#0f766e");
    c.fillStyle = body;
    c.beginPath();
    c.ellipse(0, 0, 150, 112, 0, Math.PI, 0);
    c.fill();
    c.restore();

    c.save();
    c.translate(W / 2 + headX, H * 0.42 + headY);
    c.rotate(tilt);

    const head = c.createLinearGradient(0, -110, 0, 110);
    head.addColorStop(0, "#5eead4");
    head.addColorStop(1, "#14b8a6");
    c.fillStyle = head;
    c.beginPath();
    c.ellipse(0, 0, 96, 104, 0, 0, Math.PI * 2);
    c.fill();

    c.strokeStyle = "rgba(11,18,32,0.75)";
    c.lineWidth = 5;
    c.lineCap = "round";
    c.beginPath();
    c.moveTo(-52, -34 - browLift);
    c.quadraticCurveTo(-36, -42 - browLift, -20, -34 - browLift);
    c.moveTo(20, -34 - browLift);
    c.quadraticCurveTo(36, -42 - browLift, 52, -34 - browLift);
    c.stroke();

    eye(-36, -8, eyeOpen, lookX, lookY);
    eye(36, -8, eyeOpen, lookX, lookY);

    c.strokeStyle = "#0b1220";
    c.lineWidth = 5;
    c.beginPath();
    if (mouth > 0.55) {
      c.ellipse(0, 44, 11, 16 * mouth, 0, 0, Math.PI * 2);
    } else {
      const curve = 8 + smile * 16;
      c.moveTo(-30, 44);
      c.quadraticCurveTo(0, 44 + curve, 30, 44);
    }
    c.stroke();

    if (smile > 0.2) {
      c.fillStyle = `rgba(244,114,182,${0.35 * smile})`;
      c.beginPath();
      c.ellipse(-60, 22, 12, 7, 0, 0, Math.PI * 2);
      c.ellipse(60, 22, 12, 7, 0, 0, Math.PI * 2);
      c.fill();
    }
    c.restore();
  }

  let lastDraw = 0;
  function frame(now: number): void {
    if (now - lastDraw >= 1000 / FPS) {
      draw(now);
      lastDraw = now;
    }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);

  let avatarStream: MediaStream | null = null;
  function videoTrack(): MediaStreamTrack | null {
    if (!avatarStream) avatarStream = canvas.captureStream(FPS);
    let track = avatarStream.getVideoTracks()[0];
    // The join flow toggles the camera off, which can end the track; a stopped
    // canvas track cannot restart, so mint a fresh stream instead of reusing it.
    if (!track || track.readyState === "ended") {
      avatarStream = canvas.captureStream(FPS);
      track = avatarStream.getVideoTracks()[0];
    }
    return track ?? null;
  }

  let audioCtx: AudioContext | null = null;
  let audioDest: MediaStreamAudioDestinationNode | null = null;
  function silentAudio(): MediaStreamTrack | null {
    try {
      if (!audioCtx) {
        const AC = window.AudioContext || (window as any).webkitAudioContext;
        audioCtx = new AC();
      }
      if (audioCtx.state === "suspended") void audioCtx.resume().catch(() => {});
      const existing = audioDest?.stream.getAudioTracks()[0];
      if (!existing || existing.readyState === "ended") {
        audioDest = audioCtx.createMediaStreamDestination();
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        gain.gain.value = 0;
        osc.connect(gain);
        gain.connect(audioDest);
        osc.start();
      }
      return audioDest?.stream.getAudioTracks()[0] ?? null;
    } catch {
      return null;
    }
  }

  const media = navigator.mediaDevices;
  if (media?.getUserMedia) {
    const origGum = media.getUserMedia.bind(media);
    media.getUserMedia = (constraints: MediaStreamConstraints) => {
      const wantsVideo = !!constraints?.video;
      const wantsAudio = !!constraints?.audio;
      if (!wantsVideo) {
        return origGum(constraints).catch(() => {
          const out = new MediaStream();
          const a = wantsAudio ? silentAudio() : null;
          if (a) out.addTrack(a);
          return out;
        });
      }
      const out = new MediaStream();
      const v = videoTrack();
      if (v) out.addTrack(v);
      if (wantsAudio) {
        const a = silentAudio();
        if (a) out.addTrack(a);
      }
      return Promise.resolve(out);
    };
  }
  if (media?.enumerateDevices) {
    const origEnum = media.enumerateDevices.bind(media);
    media.enumerateDevices = () =>
      origEnum()
        .then((devices) => {
          const list = [...devices];
          if (!list.some((d) => d.kind === "videoinput")) {
            list.push({
              deviceId: "relay-avatar",
              groupId: "relay",
              kind: "videoinput",
              label: "Relay Avatar",
            } as MediaDeviceInfo);
          }
          return list;
        })
        .catch(() => [] as MediaDeviceInfo[]);
  }

  const handle: Avatar2dHandle = {
    canvas,
    play,
    state: () => gesture,
    stream: videoTrack,
  };
  (window as any).__relayAvatar = handle;
  return handle;
}
