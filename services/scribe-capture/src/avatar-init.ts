/** Injected before any page script when avatar mode is on.
 *
 *  Draws a small 2D face on a detached canvas, exposes it as
 *  `window.__relayAvatar` for the worker's reaction engine, and answers
 *  getUserMedia with that canvas as the camera track (plus a silent audio
 *  track when the page asks for audio). The bot stays muted; this only makes
 *  the participant visible.
 *
 *  Kept as a plain string, like CAPTURE_INIT_SCRIPT: it runs in the page, not
 *  in our process, and must not depend on our modules.
 */
export const AVATAR_INIT_SCRIPT = String.raw`
(function () {
  if (window.__relayAvatar) return;

  var W = 640, H = 360, FPS = 24;
  var canvas = document.createElement("canvas");
  canvas.width = W; canvas.height = H;
  var ctx = canvas.getContext("2d");

  var DUR = { listen: 900, nod: 900, happy: 1300, surprised: 1100, thinking: 1400 };
  var gesture = "listen";
  var gestureAt = performance.now();

  function play(name) {
    if (!DUR[name]) return;
    gesture = name;
    gestureAt = performance.now();
  }

  var nextBlink = performance.now() + 2200 + Math.random() * 1800;
  var blinkAt = -1;

  function ease(t) { return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2; }

  function eye(x, y, open, lookX, lookY) {
    var ry = 14 * Math.max(0.08, open);
    ctx.fillStyle = "#0b1220";
    ctx.beginPath();
    ctx.ellipse(x, y, 12, ry, 0, 0, Math.PI * 2);
    ctx.fill();
    if (open > 0.3) {
      ctx.fillStyle = "rgba(255,255,255,0.92)";
      ctx.beginPath();
      ctx.arc(x + lookX + 4, y + lookY - 4, 3.5, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  function draw(now) {
    var t = Math.min(1, (now - gestureAt) / (DUR[gesture] || 900));
    var e = Math.sin(Math.PI * t);

    var bob = Math.sin(now / 900) * 3;
    var headX = 0, headY = bob, tilt = 0;
    var eyeOpen = 1, browLift = 0, mouth = 0.4, smile = 0, lookX = 0, lookY = 0;

    if (gesture === "nod") headY += Math.sin(t * Math.PI * 3) * 12 * (1 - t);
    if (gesture === "happy") {
      smile = e; headY -= e * 8; eyeOpen *= 1 - 0.55 * e;
    }
    if (gesture === "surprised") {
      browLift = e * 10; eyeOpen += e * 0.5; mouth = 0.4 + e * 0.6; headY -= e * 6;
    }
    if (gesture === "thinking") {
      lookX = 7 * e; lookY = -5 * e; browLift = 4 * e; mouth = 0.2; tilt = 0.05 * e;
    }
    if (gesture === "listen") {
      tilt = 0.04 * Math.sin(now / 1200); mouth = 0.35;
    }

    // Idle blink, independent of the gesture.
    if (blinkAt < 0 && now > nextBlink) blinkAt = now;
    if (blinkAt >= 0) {
      var bt = (now - blinkAt) / 180;
      if (bt >= 1) { blinkAt = -1; nextBlink = now + 2200 + Math.random() * 1800; }
      else eyeOpen *= 1 - Math.sin(Math.PI * bt) * 0.92;
    }

    // Background.
    var bg = ctx.createLinearGradient(0, 0, 0, H);
    bg.addColorStop(0, "#0b1220");
    bg.addColorStop(1, "#123a3a");
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, W, H);

    var halo = ctx.createRadialGradient(W / 2, H * 0.42, 20, W / 2, H * 0.42, 260);
    halo.addColorStop(0, "rgba(45,212,191,0.18)");
    halo.addColorStop(1, "rgba(45,212,191,0)");
    ctx.fillStyle = halo;
    ctx.fillRect(0, 0, W, H);

    // Shoulders.
    ctx.save();
    ctx.translate(W / 2, H + 34);
    var body = ctx.createLinearGradient(0, -160, 0, 40);
    body.addColorStop(0, "#2dd4bf");
    body.addColorStop(1, "#0f766e");
    ctx.fillStyle = body;
    ctx.beginPath();
    ctx.ellipse(0, 0, 150, 112, 0, Math.PI, 0);
    ctx.fill();
    ctx.restore();

    // Head.
    ctx.save();
    ctx.translate(W / 2 + headX, H * 0.42 + headY);
    ctx.rotate(tilt);

    var head = ctx.createLinearGradient(0, -110, 0, 110);
    head.addColorStop(0, "#5eead4");
    head.addColorStop(1, "#14b8a6");
    ctx.fillStyle = head;
    ctx.beginPath();
    ctx.ellipse(0, 0, 96, 104, 0, 0, Math.PI * 2);
    ctx.fill();

    // Brows.
    ctx.strokeStyle = "rgba(11,18,32,0.75)";
    ctx.lineWidth = 5;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(-52, -34 - browLift);
    ctx.quadraticCurveTo(-36, -42 - browLift, -20, -34 - browLift);
    ctx.moveTo(20, -34 - browLift);
    ctx.quadraticCurveTo(36, -42 - browLift, 52, -34 - browLift);
    ctx.stroke();

    eye(-36, -8, eyeOpen, lookX, lookY);
    eye(36, -8, eyeOpen, lookX, lookY);

    // Mouth.
    ctx.strokeStyle = "#0b1220";
    ctx.lineWidth = 5;
    ctx.beginPath();
    if (mouth > 0.55) {
      ctx.ellipse(0, 44, 11, 16 * mouth, 0, 0, Math.PI * 2);
    } else {
      var curve = 8 + smile * 16;
      ctx.moveTo(-30, 44);
      ctx.quadraticCurveTo(0, 44 + curve, 30, 44);
    }
    ctx.stroke();

    if (smile > 0.2) {
      ctx.fillStyle = "rgba(244,114,182," + (0.35 * smile) + ")";
      ctx.beginPath();
      ctx.ellipse(-60, 22, 12, 7, 0, 0, Math.PI * 2);
      ctx.ellipse(60, 22, 12, 7, 0, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  var lastDraw = 0;
  function frame(now) {
    if (now - lastDraw >= 1000 / FPS) { draw(now); lastDraw = now; }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);

  // Media: the avatar is the camera; audio is silence (the bot stays muted).
  var avatarStream = null;
  function videoTrack() {
    if (!avatarStream) avatarStream = canvas.captureStream(FPS);
    var track = avatarStream.getVideoTracks()[0];
    // The join flow toggles the camera off, which can end the track. A stopped
    // canvas track cannot restart, so mint a fresh stream instead of reusing it.
    if (!track || track.readyState === "ended") {
      avatarStream = canvas.captureStream(FPS);
      track = avatarStream.getVideoTracks()[0];
    }
    return track || null;
  }

  var audioCtx = null;
  var audioDest = null;
  function silentAudio() {
    try {
      if (!audioCtx) {
        var AC = window.AudioContext || window.webkitAudioContext;
        audioCtx = new AC();
      }
      if (audioCtx.state === "suspended") audioCtx.resume().catch(function () {});
      var existing = audioDest && audioDest.stream.getAudioTracks()[0];
      if (!existing || existing.readyState === "ended") {
        audioDest = audioCtx.createMediaStreamDestination();
        var osc = audioCtx.createOscillator();
        var gain = audioCtx.createGain();
        gain.gain.value = 0;
        osc.connect(gain);
        gain.connect(audioDest);
        osc.start();
      }
      return audioDest.stream.getAudioTracks()[0] || null;
    } catch (e) { return null; }
  }

  var media = navigator.mediaDevices;
  if (media && media.getUserMedia) {
    var origGum = media.getUserMedia.bind(media);
    media.getUserMedia = function (constraints) {
      constraints = constraints || {};
      var wantsVideo = !!constraints.video;
      var wantsAudio = !!constraints.audio;
      if (!wantsVideo) {
        return origGum(constraints).catch(function () {
          var out = new MediaStream();
          var a = wantsAudio ? silentAudio() : null;
          if (a) out.addTrack(a);
          return out;
        });
      }
      var out = new MediaStream();
      var v = videoTrack();
      if (v) out.addTrack(v);
      if (wantsAudio) {
        var a = silentAudio();
        if (a) out.addTrack(a);
      }
      return Promise.resolve(out);
    };
  }
  if (media && media.enumerateDevices) {
    var origEnum = media.enumerateDevices.bind(media);
    media.enumerateDevices = function () {
      return origEnum().then(function (devices) {
        var list = Array.prototype.slice.call(devices);
        var hasCam = list.some(function (d) { return d.kind === "videoinput"; });
        if (!hasCam) list.push({ deviceId: "relay-avatar", groupId: "relay", kind: "videoinput", label: "Relay Avatar" });
        return list;
      }).catch(function () { return []; });
    };
  }

  window.__relayAvatar = {
    play: play,
    state: function () { return gesture; },
    stream: videoTrack,
  };
})();
`;
