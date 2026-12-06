// CloudGrid core — Govee H703B BLE protocol + image sampler.
// Self-contained, no build step: the packet encoder, BLE device wrapper, and
// image/video sampler that let the UI drive real hardware in Chrome/Edge/Brave
// (Web Bluetooth). Reverse-engineering tools that informed it live in tools/.
(function () {
  "use strict";

  // ---- BLE diagnostics log -------------------------------------------------
  // A timestamped ring buffer of BLE events so connection problems (disconnect
  // storms, slow/failed scene writes, GATT errors) are visible after the fact.
  // Export the readable text via CG.bleLog() or the "Copy BLE log" button.
  const BLE_LOG = [];
  const BLE_LOG_MAX = 1200;
  let bleT0 = Date.now();
  function bleLogEvent(type, detail) {
    const e = { t: Date.now() - bleT0, type };
    if (detail) Object.assign(e, detail);
    BLE_LOG.push(e);
    if (BLE_LOG.length > BLE_LOG_MAX) BLE_LOG.shift();
    // Mirror the notable events to the console so they're watchable live.
    if (type === "attach" || type === "disconnect" || type.indexOf("error") >= 0 ||
        type === "reconnect-ok" || type === "reconnect-giveup") {
      try { console.log("[BLE +" + e.t + "ms] " + type, detail || ""); } catch (x) {}
    }
  }
  function bleLogText() {
    const lines = BLE_LOG.map((e) => {
      const { t, type } = e;
      const kv = Object.keys(e).filter((k) => k !== "t" && k !== "type").map((k) => k + "=" + e[k]).join(" ");
      return ("+" + t + "ms").padEnd(11) + String(type).padEnd(16) + kv;
    });
    return "CloudGrid BLE log — " + BLE_LOG.length + " events over " + Math.round((Date.now() - bleT0) / 1000) + "s\n" + lines.join("\n");
  }
  function bleLogClear() { BLE_LOG.length = 0; bleT0 = Date.now(); }

  // Rolling Bluetooth throughput, so the animation loop can pace itself to what
  // the link can actually display, and so the achievable frame rate is
  // inspectable (CG.bleRate()) for planning. Each scene write's wall time is
  // sampled. The cost is dominated by the per-packet inter-write sleep (see
  // setScene), so write time scales with packet count, not raw BLE bandwidth:
  // an 88-segment full-color frame is ~9 packets ≈ 110ms; a 3-packet scroll
  // frame ≈ 37ms. Measured ceiling: a full-grid frame sustains ~3 writes/sec
  // before Windows BLE starts dropping the link, so the loop leaves idle time
  // between writes rather than pushing as fast as the writes return.
  const BLE_RATE = { last: 0, ema: 0, n: 0, lastPkts: 0 };
  function bleRateSample(ms, pkts) {
    BLE_RATE.last = ms; BLE_RATE.lastPkts = pkts;
    BLE_RATE.ema = BLE_RATE.n ? BLE_RATE.ema + (ms - BLE_RATE.ema) / Math.min(BLE_RATE.n + 1, 20) : ms;
    BLE_RATE.n++;
  }
  function bleRate() {
    const w = Math.round(BLE_RATE.ema) || 0;
    return {
      lastWriteMs: BLE_RATE.last, avgWriteMs: w, lastPkts: BLE_RATE.lastPkts, samples: BLE_RATE.n,
      // Ceiling if we pushed back-to-back (we don't — a stability gap is added on top).
      writeBoundFps: w ? Math.round((1000 / w) * 10) / 10 : 0,
    };
  }

  // ---- packet.ts -----------------------------------------------------------
  // A Govee BLE control packet is 20 bytes: up to 19 payload bytes, zero-padded,
  // then an XOR checksum of the first 19 bytes.
  function buildPacket(leading) {
    const b = new Uint8Array(20);
    b.set(leading.slice(0, 19));
    let c = 0;
    for (let i = 0; i < 19; i++) c ^= b[i];
    b[19] = c;
    return b;
  }

  // ---- a3.ts ---------------------------------------------------------------
  const COMMIT = [0x33, 0x05, 0x0a, 0x20, 0x03];

  function buildSceneLeadings(entries, opts) {
    opts = opts || {};
    // The wire format addresses segments and group sizes with single bytes, so a
    // scene can carry at most 255 lit segments. The H703B tops out at 90, so this
    // only guards future, larger controllers from silently wrapping to garbage.
    if (entries.length > 255) throw new Error("scene has " + entries.length + " lit segments; the 1-byte protocol caps at 255");
    const dir = opts.dir != null ? opts.dir : 0x13;
    // The caller controls speed. dir 0x13 holds the design static at speed 0 and
    // smoothly flows the dot colors (Gradient) at speed > 0; the UI passes 0 for
    // Static and for live-animation frames (which are static scenes it swaps),
    // and the slider value for Gradient and the motion effects.
    const speed = opts.speed != null ? opts.speed : 0x32;
    const bright = opts.bright != null ? opts.bright : 0x64;
    const bg = opts.bg || [1, 1, 1];

    // Group segments by identical color (preserving first-seen order).
    const groups = new Map();
    for (const e of entries) {
      const key = (e.r & 0xff) + "," + (e.g & 0xff) + "," + (e.b & 0xff);
      let grp = groups.get(key);
      if (!grp) {
        grp = { r: e.r & 0xff, g: e.g & 0xff, b: e.b & 0xff, segs: [] };
        groups.set(key, grp);
      }
      grp.segs.push(e.seg & 0xff);
    }

    const payload = [0x01, 0x02, 0x03, dir, speed, bright, bg[0] & 0xff, bg[1] & 0xff, bg[2] & 0xff, groups.size];
    for (const grp of groups.values()) {
      payload.push(grp.segs.length & 0xff, grp.r, grp.g, grp.b);
      for (const s of grp.segs) payload.push(s);
    }

    const total = Math.max(2, Math.ceil(payload.length / 17));
    payload[1] = total & 0xff; // packet count

    const packets = [];
    for (let i = 0; i < total; i++) {
      const chunk = payload.slice(i * 17, i * 17 + 17);
      while (chunk.length < 17) chunk.push(0);
      const index = i === total - 1 ? 0xff : i;
      packets.push([0xa3, index].concat(chunk));
    }
    return packets;
  }

  // The exact inverse of buildSceneLeadings: take the a3 chunks that were (or
  // would be) sent and reconstruct the on-device segment state. This is the
  // controller emulator for the per-segment format — the preview renders the same
  // bytes the device gets, so it can't drift from the wire. `pkts` are the 19-byte
  // a3 leadings ([0xa3, index, …17 payload bytes]); `total` is the strip's segment
  // count (the device fills every UNLISTED segment with the background).
  //
  // Returns { perSegment, dir, speed, bright, bg, phys }. `perSegment` is false
  // for the rich 0x02 parametric scenes (a particle program, not a segment list) —
  // those need a different emulator, so the caller skips static rendering. `phys`
  // is a length-`total` array of [r,g,b] (background-filled, listed segments
  // overridden); the OFF sentinel [1,1,1] is preserved verbatim so the round-trip
  // is exact — turning it back into "unlit" is the caller's display choice.
  function decodeSceneLeadings(pkts, total) {
    // Reassemble the flat payload from the chunks (drop the [0xa3, index] header
    // on each). Packet boundaries are irrelevant: the device concatenates too.
    const payload = [];
    for (const p of pkts) for (let i = 2; i < p.length; i++) payload.push(p[i] & 0xff);
    const fmt = payload[2];
    const dir = payload[3], speed = payload[4], bright = payload[5];
    const bg = [payload[6] & 0xff, payload[7] & 0xff, payload[8] & 0xff];
    if (fmt !== 0x03) return { perSegment: false, dir, speed, bright, bg, phys: null };
    const groupCount = payload[9];
    const phys = new Array(total);
    for (let i = 0; i < total; i++) phys[i] = [bg[0], bg[1], bg[2]];
    let o = 10;
    for (let gi = 0; gi < groupCount; gi++) {
      const segCount = payload[o++] & 0xff;
      const r = payload[o++] & 0xff, g = payload[o++] & 0xff, b = payload[o++] & 0xff;
      for (let s = 0; s < segCount; s++) {
        const seg = payload[o++] & 0xff;
        if (seg < total) phys[seg] = [r, g, b];
      }
    }
    return { perSegment: true, dir, speed, bright, bg, phys };
  }

  // Decode the metadata of a rich 0x02 parametric scene (universe, glows, spins,
  // wave). These are an on-device particle/animation program, not a segment list,
  // so this does NOT reproduce the exact motion — it extracts what we can render a
  // faithful APPROXIMATE preview from: the palette, the background, and the motion
  // family. Returns null for non-0x02 streams.
  //
  // Layout (verified across all 7 captured scenes): after the 9-byte header comes
  // an 11-byte global-parameter preamble, then the palette: a 1-byte color count
  // at body offset 11, followed by that many RGB triples. The remaining bytes are
  // the per-particle program (type-dependent), which we don't decode here.
  //   type: 1 = gradient/glow (palette blended, slow flow)
  //         2 / 5 = moving dots (palette dots drifting/spinning along the strip)
  function decodeParametricScene(pkts) {
    const payload = [];
    for (const p of pkts) for (let i = 2; i < p.length; i++) payload.push(p[i] & 0xff);
    if (payload[2] !== 0x02) return null;
    const type = payload[3], speed = payload[4], bright = payload[5];
    const bg = [payload[6] & 0xff, payload[7] & 0xff, payload[8] & 0xff];
    const countIdx = 9 + 11; // header(9) + global-param preamble(11) = palette count
    const count = payload[countIdx];
    const palette = [];
    if (count >= 1 && count <= 32) {
      let o = countIdx + 1;
      for (let i = 0; i < count && o + 2 < payload.length; i++) {
        palette.push([payload[o] & 0xff, payload[o + 1] & 0xff, payload[o + 2] & 0xff]);
        o += 3;
      }
    }
    return { fmt: 0x02, type, speed, bright, bg, palette };
  }

  // ---- scenes.ts -----------------------------------------------------------
  // Govee's built-in scenes (Aurora, Fire, Wave…) are programs the controller
  // runs itself. Each is a small parameter blob from Govee's scene library
  // (web/govee-scenes.js), uploaded as an a3 stream of type 0x02 and started with
  // 33 05 04 <scene code>, the way the Govee Home app does it (captured, and
  // ScenesOp / MultiNewScenesControllerV2 in the decompiled app). Once sent, the
  // light animates on its own: smooth, no frame streaming, no fps cap.
  //
  // The blob is [layerCount, {len, layer}...]. Each layer (ParamsV2.RgbICEffect
  // in the app) is one effect running over an area of the strand:
  //   area      [areaByte, areaMode, arg, arg]   where on the strand it runs
  //   brights   [brightMode, n, n × 6 bytes]      brightness pulses (max, min, order, speed, …)
  //   color     [mode, speed, duration, n, n × RGB]  the colors and how they change
  //   moveIn    [move|order, offset, speed]       motion inside the area
  //   moveAll   [move|order, offset, speed, priority]  motion of the area itself
  const b64ToBytes = (s) => Array.from(atob(s), (c) => c.charCodeAt(0));

  // Parse a scene blob into layers. Returns null unless every layer consumes
  // exactly its declared length, so an unknown variant is never half-edited.
  function parseSceneParam(bytes) {
    try {
      const n = bytes[0], layers = [];
      let o = 1;
      for (let li = 0; li < n; li++) {
        const len = bytes[o], L = bytes.slice(o + 1, o + 1 + len);
        if (L.length !== len) return null;
        o += 1 + len;
        const nb = L[5];
        let i = 6;
        const brights = [];
        for (let k = 0; k < nb; k++, i += 6) brights.push(L.slice(i, i + 6));
        const nc = L[i + 3];
        const color = { mode: L[i], speed: L[i + 1], duration: L[i + 2], colors: [] };
        i += 4;
        for (let k = 0; k < nc; k++, i += 3) color.colors.push(L.slice(i, i + 3));
        const moveIn = L.slice(i, i + 3), moveAll = L.slice(i + 3, i + 7);
        if (i + 7 !== len || moveAll.length !== 4) return null;
        layers.push({ head: L.slice(0, 5), brights, color, moveIn, moveAll });
      }
      return o === bytes.length ? layers : null;
    } catch (e) { return null; }
  }
  function buildSceneParam(layers) {
    const out = [layers.length];
    for (const ly of layers) {
      const L = ly.head.slice(0, 4).concat([ly.head[4], ly.brights.length]);
      for (const b of ly.brights) L.push(...b);
      L.push(ly.color.mode, ly.color.speed, ly.color.duration, ly.color.colors.length);
      for (const c of ly.color.colors) L.push(...c);
      L.push(...ly.moveIn, ...ly.moveAll);
      out.push(L.length, ...L);
    }
    return out;
  }
  // Named view of a layer, and back, so recipes can be written as specs instead
  // of bytes. Field names follow ParamsV2.RgbICEffect in the Govee app; what
  // each value does on the strand is in docs/scene-recipes.md.
  //   area:    { num, index, mode, a, b }  (mode 0/1: a,b are one 16-bit value)
  //   flag:    byte 4 of the layer (unnamed in the app)
  //   brights: [{ max, min, order, speed, e, f }]
  //   color:   { reverse, type, speed, duration, colors: [[r,g,b]] }
  //   moveIn:  { on, order, offset, speed }
  //   moveAll: { on, order, offset, speed, priority }
  function layerToSpec(ly) {
    const [area, mode, a, b, flag] = ly.head;
    return {
      area: { num: area >> 4, index: area & 15, mode, a, b }, flag,
      brights: ly.brights.map(([max, min, order, speed, e, f]) => ({ max, min, order, speed, e, f })),
      color: { reverse: !!(ly.color.mode & 0x80), type: ly.color.mode & 0x0f, speed: ly.color.speed, duration: ly.color.duration, colors: ly.color.colors.map((c) => c.slice()) },
      moveIn: { on: !!(ly.moveIn[0] >> 4), order: ly.moveIn[0] & 15, offset: ly.moveIn[1], speed: ly.moveIn[2] },
      moveAll: { on: !!(ly.moveAll[0] >> 4), order: ly.moveAll[0] & 15, offset: ly.moveAll[1], speed: ly.moveAll[2], priority: ly.moveAll[3] },
    };
  }
  function specToLayer(s) {
    const ar = s.area || {}, c = s.color || {}, mi = s.moveIn || {}, ma = s.moveAll || {};
    const B = (v, d) => (v == null ? d : v) & 0xff;
    return {
      head: [(B(ar.num, 0) & 15) << 4 | (B(ar.index, 0) & 15), B(ar.mode, 0), B(ar.a, 0), B(ar.b, 1), B(s.flag, 0)],
      brights: (s.brights || [{}]).map((x) => [B(x.max, 255), B(x.min, 255), B(x.order, 0), B(x.speed, 0), B(x.e, 0), B(x.f, 0)]),
      color: { mode: (c.reverse ? 0x80 : 0) | B(c.type, 0), speed: B(c.speed, 0), duration: B(c.duration, 0), colors: (c.colors || [[255, 255, 255]]).map((x) => x.map((v) => v & 0xff)) },
      moveIn: [(mi.on ? 0x10 : 0) | B(mi.order, 0), B(mi.offset, 0), B(mi.speed, 0)],
      moveAll: [(ma.on ? 0x10 : 0) | B(ma.order, 0), B(ma.offset, 0), B(ma.speed, 0), B(ma.priority, 0)],
    };
  }
  // Custom scenes built from scratch. Each takes the colors ([r,g,b] list), a
  // speed 1..100 and a direction, and returns layer specs (see specToLayer).
  // The light plays each recipe on each of its strands. Speed bytes are steep
  // near the top: for movement 200 ≈ 25 s a lap of a 45-dot strand and 240 ≈ 5 s;
  // for brightness 200 ≈ 2 s fades and 215 ≈ ¼ s (measured on the ceiling).
  const moveSpeed = (s) => Math.round(200 + (Math.max(1, Math.min(100, s)) / 100) * 52);
  const fadeSpeed = (s) => Math.round(194 + (Math.max(1, Math.min(100, s)) / 100) * 24);
  const dimRgb = (c, f) => c.map((v) => Math.round(v * f));
  const mix = (a, b, f) => a.map((v, i) => Math.round(v + (b[i] - v) * f));
  // Column fades (Rainbow, Wave). A panel is a strand snaking down and up 4
  // columns of 11, so 4 segments are the 4 columns. Every column fades through
  // the whole list, one entry behind its neighbour. The list is long (12) and its
  // neighbours are close, so the columns sit just a little apart and the fade has
  // no visible step; duration 0 means no hold on each colour.
  const COLUMN_STEPS = 12;
  const rainbowHues = (n) => Array.from({ length: n }, (_, i) => hexToRgb(hslHex(i / n, 1, 0.5)));
  // The palette as a closed loop of n colours blended between neighbours, so a
  // fade through it never jumps (two colours go A → B → A).
  const smoothLoop = (cs, n) => Array.from({ length: n }, (_, i) => {
    const x = (i * cs.length) / n, k = Math.floor(x);
    return mix(cs[k % cs.length], cs[(k + 1) % cs.length], x - k);
  });
  const waveList = (cs) => smoothLoop(cs.length > 1 ? cs : [cs[0], dimRgb(cs[0], 0.15)], COLUMN_STEPS);
  const colorSpeed = (s) => fadeSpeed(s) + 30;
  const columnFade = (list, speed, reverse, priority) => ({ area: { mode: 0, a: 0, b: 4 }, brights: [{ max: 255, min: 255 }],
    color: { reverse: !!reverse, type: 2, speed: colorSpeed(speed), duration: 0, colors: list }, moveAll: { priority: priority || 0 } });
  // White dots popping on and off at random, drawn over the layers below.
  const sparkleLayer = (speed, color) => ({ area: { mode: 2, a: 8, b: 4 }, brights: [{ max: 255, min: 0, order: 3, speed: fadeSpeed(speed) + 14, e: 2, f: 2 }],
    color: { type: 0, colors: [color || [255, 255, 255]] }, moveAll: { priority: 2 } });
  const FIREFLY = [[190, 255, 40], [255, 210, 40], [120, 255, 70]];
  const OCEAN = [[0, 40, 255], [0, 150, 255], [0, 230, 210], [0, 90, 255]];
  const SCENE_RECIPES = {
    // A 10-dot comet, bright head and fading tail, travelling the strand.
    // Backward flips the start, the fade and the direction, as the app's Meteor does.
    comet(colors, { speed, reverse }) {
      return [{ area: { num: 2, index: reverse ? 9 : 0, mode: 1, a: 0, b: 10 }, flag: 2,
        brights: [{ max: 255, min: 8, order: reverse ? 0 : 2 }],
        color: { type: 2, colors: colors.slice(0, 3) },
        moveAll: { on: true, order: reverse ? 2 : 0, offset: 0, speed: moveSpeed(speed) } }];
    },
    // Random dots fading in and out over a dim wash of the first color.
    twinkle(colors, { speed }) {
      const stars = colors.length > 1 ? colors.slice(1) : [[255, 255, 255]];
      return [
        { area: { mode: 0, a: 0, b: 1 }, brights: [{ max: 60, min: 60 }], color: { type: 0, colors: [colors[0]] }, moveAll: { priority: 1 } },
        { area: { mode: 2, a: 6, b: 3 }, brights: [{ max: 255, min: 0, order: 3, speed: fadeSpeed(speed), e: 5, f: 5 }],
          color: { type: 1, colors: stars }, moveAll: { priority: 2 } },
      ];
    },
    // Blocks of each color, end to end, rotating along the strand.
    chase(colors, { speed, reverse }) {
      return [{ area: { mode: 0, a: 0, b: Math.max(2, colors.length * 2) }, brights: [{ max: 255, min: 255 }],
        color: { type: 2, colors }, moveAll: { on: true, order: reverse ? 2 : 0, offset: 0, speed: moveSpeed(speed) } }];
    },
    // The colors blended into each other along the strand, with every segment
    // fading on through the list over time. Like Aurora, the smoothness comes
    // from color change in place; moving the dots instead shows each step.
    flow(colors, { speed, reverse }) {
      const cs = colors.length > 1 ? colors : [colors[0], dimRgb(colors[0], 0.15)];
      return [{ area: { mode: 0, a: 0, b: cs.length }, brights: [{ max: 255, min: 255 }],
        color: { reverse: !!reverse, type: 3, speed: colorSpeed(speed), duration: 20, colors: cs } }];
    },
    // The full spectrum rolling across the columns: each column fades through
    // every hue, a twelfth of the wheel behind its neighbour. Ignores the design.
    rainbow(_colors, { speed, reverse, steps }) {
      return [columnFade(rainbowHues(steps || COLUMN_STEPS), speed, reverse)];
    },
    // The same rolling fade in the design's colours.
    wave(colors, { speed, reverse }) {
      return [columnFade(waveList(colors), speed, reverse)];
    },
    // The whole strand breathing between bright and dark, one color per segment.
    breathe(colors, { speed }) {
      return [{ area: { mode: 0, a: 0, b: colors.length }, brights: [{ max: 255, min: 10, order: 1, speed: fadeSpeed(speed), e: 5, f: 5 }],
        color: { type: 2, colors } }];
    },
    // White glints popping over a dim, still gradient of the design's colours.
    sparkle(colors, { speed }) {
      const cs = colors.length > 1 ? colors : [colors[0], colors[0]];
      return [{ area: { mode: 0, a: 0, b: cs.length }, brights: [{ max: 90, min: 90 }], color: { type: 3, colors: cs }, moveAll: { priority: 1 } },
        sparkleLayer(speed)];
    },
    // Rainbow with white glints over it.
    rainbowSparkle(_colors, { speed, reverse, steps }) {
      return [columnFade(rainbowHues(steps || COLUMN_STEPS), speed, reverse, 1), sparkleLayer(speed)];
    },
    // Many random dots in every hue fading in and out over black.
    confetti(_colors, { speed }) {
      return [{ area: { mode: 2, a: 14, b: 8 }, brights: [{ max: 255, min: 0, order: 3, speed: fadeSpeed(speed), e: 5, f: 5 }],
        color: { type: 1, colors: rainbowHues(7) } }];
    },
    // A few warm green-yellow dots slowly glowing up and fading in the dark.
    fireflies(_colors, { speed }) {
      return [{ area: { mode: 2, a: 5, b: 2 }, brights: [{ max: 255, min: 0, order: 3, speed: fadeSpeed(speed) - 8, e: 10, f: 30 }],
        color: { type: 1, colors: FIREFLY } }];
    },
    // Theatre lights: runs of 2 lit dots and 2 dark marching along the strand,
    // the lit dots taking the design's colours in turn.
    marquee(colors, { speed, reverse }) {
      return [{ area: { mode: 3, a: 2, b: 2 }, brights: [{ max: 255, min: 255 }],
        color: { type: colors.length > 1 ? 1 : 0, colors },
        moveAll: { on: true, order: reverse ? 2 : 0, offset: 0, speed: moveSpeed(speed) } }];
    },
    // Blues and teals rolling across the columns with white glints.
    ocean(_colors, { speed, reverse }) {
      return [columnFade(smoothLoop(OCEAN, COLUMN_STEPS), speed, reverse, 1), sparkleLayer(speed)];
    },
  };
  // Emulate one strand of a custom recipe at time `t` seconds, for the grid
  // preview: [r,g,b] per dot from the strand's start, or null when unknown. The
  // motion follows each recipe's layers; timing is fitted to what was seen on
  // the ceiling (moves: 200 ≈ 1.1 s a step, 240 ≈ 0.22 s; fades: 200 ≈ 2 s,
  // 215 ≈ ¼ s), so the shapes are right and the pace is approximate.
  const stepSec = (sp) => 0.00625 * Math.pow(Math.max(1, 256 - sp), 1.285);
  const rampSec = (sp) => 2 * Math.pow(8, (200 - sp) / 15);
  // Random dots that fade up and down: `groups` staggered sets of `count` dots,
  // each set re-picked every cycle, as area mode 2 does.
  function randomDots(out, len, t, cycle, count, cs, groups) {
    for (let g = 0; g < groups; g++) {
      const tt = t + (g * cycle) / groups, c = Math.floor(tt / cycle), f = Math.sin(Math.PI * ((tt % cycle) / cycle));
      let seed = ((c * 31 + g) * 2654435761) >>> 0;
      const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296);
      for (let k = 0; k < count; k++) { const p = Math.floor(rnd() * len), col = cs[Math.floor(rnd() * cs.length)]; out[p] = mix(out[p], col, f); }
    }
  }
  // A column fade: every column (a quarter of the strand) fades through `list`,
  // one entry behind its neighbour.
  function columnPreview(out, len, list, speed, reverse, t) {
    const n = list.length, period = 0.06 * (256 - colorSpeed(speed)) + 0.4, ph = (t / period) * (reverse ? -1 : 1);
    for (let i = 0; i < len; i++) {
      const x = ph + Math.floor((i * 4) / len), k = Math.floor(x);
      out[i] = mix(list[((k % n) + n) % n], list[(((k + 1) % n) + n) % n], x - k);
    }
  }
  const sparkleCycle = (speed) => 2 * rampSec(fadeSpeed(speed) + 14) + 0.15;
  function previewRecipe(id, colors, opts, len, t) {
    if (!colors || !colors.length || len < 1) return null;
    const { speed = 50, reverse = false, steps = COLUMN_STEPS } = opts || {};
    const out = Array.from({ length: len }, () => [0, 0, 0]);
    const at = (i) => (reverse ? len - 1 - i : i); // strand position from the moving end
    if (id === "comet") {
      const cs = colors.slice(0, 3), n = 10, step = Math.floor(t / stepSec(moveSpeed(speed)));
      for (let k = 0; k < n; k++) { // k = 0 tail … n-1 head
        const c = cs[Math.min(cs.length - 1, Math.floor((k * cs.length) / n))];
        const pos = (((step + k) % len) + len) % len;
        out[at(pos)] = dimRgb(c, (8 + ((255 - 8) * k) / (n - 1)) / 255);
      }
    } else if (id === "chase") {
      const segs = Math.max(2, colors.length * 2), shift = Math.floor(t / stepSec(moveSpeed(speed)));
      for (let i = 0; i < len; i++) out[at((i + shift) % len)] = colors[Math.floor((i * segs) / len) % colors.length];
    } else if (id === "marquee") {
      const shift = Math.floor(t / stepSec(moveSpeed(speed)));
      for (let i = 0; i < len; i++) if (i % 4 < 2) out[at((i + shift) % len)] = colors[Math.floor(i / 4) % colors.length];
    } else if (id === "flow") {
      const cs = colors.length > 1 ? colors : [colors[0], dimRgb(colors[0], 0.15)];
      const n = cs.length, period = 0.06 * (256 - colorSpeed(speed)) + 0.4;
      const ph = (t / period) * (reverse ? -1 : 1);
      const colorAt = (seg) => { const x = ph + seg, i = Math.floor(x); return mix(cs[((i % n) + n) % n], cs[(((i + 1) % n) + n) % n], x - i); };
      for (let i = 0; i < len; i++) { const x = (i * n) / len, s = Math.floor(x); out[i] = mix(colorAt(s), colorAt(s + 1), x - s); }
    } else if (id === "rainbow" || id === "rainbowSparkle") {
      columnPreview(out, len, rainbowHues(steps), speed, reverse, t);
      if (id === "rainbowSparkle") randomDots(out, len, t, sparkleCycle(speed), 3, [[255, 255, 255]], 2);
    } else if (id === "wave") {
      columnPreview(out, len, waveList(colors), speed, reverse, t);
    } else if (id === "ocean") {
      columnPreview(out, len, smoothLoop(OCEAN, COLUMN_STEPS), speed, reverse, t);
      randomDots(out, len, t, sparkleCycle(speed), 3, [[255, 255, 255]], 2);
    } else if (id === "sparkle") {
      const cs = colors.length > 1 ? colors : [colors[0], colors[0]], n = cs.length;
      for (let i = 0; i < len; i++) { const x = (i * (n - 1)) / Math.max(1, len - 1), k = Math.min(n - 2, Math.floor(x)); out[i] = dimRgb(n > 1 ? mix(cs[k], cs[k + 1], x - k) : cs[0], 90 / 255); }
      randomDots(out, len, t, sparkleCycle(speed), 3, [[255, 255, 255]], 2);
    } else if (id === "confetti") {
      randomDots(out, len, t, 2 * rampSec(fadeSpeed(speed)) + 0.2, 5, rainbowHues(7), 2);
    } else if (id === "fireflies") {
      randomDots(out, len, t, 2 * rampSec(fadeSpeed(speed) - 8) + 1, 2, FIREFLY, 2);
    } else if (id === "breathe") {
      const r = rampSec(fadeSpeed(speed)), f = (0.04 + 0.96 * (0.5 + 0.5 * Math.cos((2 * Math.PI * t) / (2 * r))));
      for (let i = 0; i < len; i++) out[i] = dimRgb(colors[Math.floor((i * colors.length) / len)], f);
    } else if (id === "twinkle") {
      const stars = colors.length > 1 ? colors.slice(1) : [[255, 255, 255]];
      const bg = dimRgb(colors[0], 60 / 255), cycle = 2 * rampSec(fadeSpeed(speed)) + 0.2;
      for (let i = 0; i < len; i++) out[i] = bg;
      const c = Math.floor(t / cycle), f = Math.sin(Math.PI * ((t % cycle) / cycle));
      let seed = (c * 2654435761) >>> 0;
      const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296);
      const count = 3 + Math.floor(rnd() * 4);
      for (let k = 0; k < count; k++) { const p = Math.floor(rnd() * len); out[p] = mix(bg, stars[k % stars.length], f); }
    } else return null;
    return out;
  }
  function buildRecipe(id, colors, opts) {
    const r = SCENE_RECIPES[id];
    if (!r || !colors || !colors.length) return null;
    return r(colors, opts || {}).map(specToLayer);
  }
  // Swap a scene's colors for `palette` ([r,g,b] list). Black stays black (it is
  // a gap in the effect) and near-greys like white sparkles stay as they are;
  // every other distinct color takes the next palette color, scaled to the
  // original's brightness so dim glow layers stay dim.
  function recolorScene(layers, palette) {
    if (!palette || !palette.length) return layers;
    const map = new Map();
    const out = layers.map((ly) => ({ ...ly, color: { ...ly.color, colors: ly.color.colors.map((c) => {
      const mx = Math.max(c[0], c[1], c[2]), mn = Math.min(c[0], c[1], c[2]);
      if (mx < 8 || (mx - mn) / mx < 0.2) return c;
      const key = c.join(",");
      if (!map.has(key)) map.set(key, palette[map.size % palette.length]);
      const p = map.get(key), pm = Math.max(p[0], p[1], p[2]) || 1;
      return p.map((v) => Math.round((v * mx) / pm));
    }) } }));
    return out;
  }
  // Apply one of a scene's speed levels. `config` is the library's speedInfo
  // config (one entry per layer "page"): color → color speed, moveIn / moveAll →
  // motion speeds, bright → a brightness pulse's speed. Mirrors SceneSpeedM.
  function sceneSpeedLevels(config) {
    let n = 0;
    for (const p of config || []) for (const k of ["color", "moveIn", "moveAll"]) if (p[k]) n = Math.max(n, p[k].length);
    for (const p of config || []) for (const b of p.bright || []) n = Math.max(n, (b.brightValue || []).length);
    return n;
  }
  function setSceneSpeed(layers, config, index) {
    return layers.map((ly, page) => {
      const p = (config || []).find((c) => c.page === page);
      if (!p) return ly;
      const pick = (arr) => (arr && arr.length ? arr[Math.min(index, arr.length - 1)] : null);
      const next = { ...ly, color: { ...ly.color }, moveIn: ly.moveIn.slice(), moveAll: ly.moveAll.slice(), brights: ly.brights.map((b) => b.slice()) };
      if (pick(p.color) != null) next.color.speed = pick(p.color);
      if (pick(p.moveIn) != null) next.moveIn[2] = pick(p.moveIn);
      if (pick(p.moveAll) != null) next.moveAll[2] = pick(p.moveAll);
      for (const b of p.bright || []) {
        const v = pick(b.brightValue), bi = Number(b.brightPage);
        if (v != null && next.brights[bi]) next.brights[bi][3] = v;
      }
      return next;
    });
  }
  // a3 stream for a scene blob: [01, packetCount, 02, ...blob], 17 bytes a packet.
  function buildSceneParamLeadings(bytes) {
    const payload = [0x01, 0x00, 0x02].concat(bytes);
    const total = Math.max(2, Math.ceil(payload.length / 17));
    payload[1] = total;
    const packets = [];
    for (let i = 0; i < total; i++) {
      const chunk = payload.slice(i * 17, i * 17 + 17);
      while (chunk.length < 17) chunk.push(0);
      packets.push([0xa3, i === total - 1 ? 0xff : i].concat(chunk));
    }
    return packets;
  }
  const sceneModePacket = (code) => [0x33, 0x05, 0x04, code & 0xff, (code >> 8) & 0xff];

  // ---- ble.ts --------------------------------------------------------------
  const SERVICE = "00010203-0405-0607-0809-0a0b0c0d1910";
  const WRITE_CHAR = "00010203-0405-0607-0809-0a0b0c0d2b11";
  const LAST_DEVICE_KEY = "cloudgrid-device-id";
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const LAN_DEVICE_KEY = "cloudgrid-lan";
  const b64 = (u8) => btoa(String.fromCharCode.apply(null, u8));

  // One instance per physical controller. `slot` picks which remembered-device
  // keys this instance owns; slot 0 keeps the original key so an existing
  // single-light setup reconnects exactly as before.
  //
  // Two transports, same packets. Wi-Fi (`lan`) goes through the local Bun
  // server's UDP relay (server/lan.ts) and sends a whole scene as one datagram;
  // Bluetooth (`writeChar`) writes 20-byte packets one at a time. Wi-Fi wins when
  // both are up; a failed Wi-Fi write falls back to an open Bluetooth link.
  class GoveeDevice {
    constructor(slot) {
      this.slot = slot || 0;
      this.lan = null; // { ip, device, sku, ble } from /api/lan/scan
      this.device = null;
      this.writeChar = null;
      this.keepAlive = null;
      this.chain = Promise.resolve();
      this.onDisconnect = null; // called with (intentional) on any drop
      this.onReconnect = null; // called when an auto-reconnect succeeds
      this._wantDisconnect = false;
      this._reconnecting = false;
      this._sceneBusy = false; // true while a multi-packet setScene is in flight
      this._onGattDisconnect = null; // bound listener, removed before re-adding
    }
    get connected() {
      return !!this.lan || !!this.writeChar;
    }
    get transport() {
      return this.lan ? "wifi" : this.writeChar ? "bluetooth" : null;
    }
    get name() {
      if (this.device && this.device.name) return this.device.name;
      return this.lan ? "Govee_" + this.lan.sku + "_" + this.lan.ble : "(unknown)";
    }
    // The 4 hex digits both transports share: the end of the Bluetooth name
    // (Govee_H703B_642D) and of the LAN device id. Used to stop two slots from
    // driving the same light over different links.
    get hwId() {
      if (this.lan) return this.lan.ble;
      const m = this.device && /_([0-9A-F]{4})$/i.exec(this.device.name || "");
      return m ? m[1].toUpperCase() : null;
    }
    // The H703 lights the local server can reach over Wi-Fi; [] when there is
    // no relay (Railway, or the server isn't running locally).
    static async scanLan() {
      try {
        const r = await fetch("/api/lan/scan");
        if (!r.ok) return [];
        return (await r.json()).lights || [];
      } catch (e) { return []; }
    }
    static lanKey(slot) { return LAN_DEVICE_KEY + "-" + (slot || 0); }
    static knownLan(slot) {
      try { return localStorage.getItem(GoveeDevice.lanKey(slot)); } catch (e) { return null; }
    }
    // Bind this slot to a light found by scanLan, after the light answers a
    // status request (so a stale scan entry can't count as connected).
    async connectLan(light) {
      const r = await fetch("/api/lan/status", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ip: light.ip }) });
      if (!r.ok) throw new Error("Light " + light.ble + " didn't answer over Wi-Fi");
      this.lan = light;
      this._wantDisconnect = false;
      try { localStorage.setItem(GoveeDevice.lanKey(this.slot), light.device); } catch (e) {}
      bleLogEvent("wifi-attach", { ip: light.ip, id: light.ble });
    }
    async _lanSend(leadings) {
      const command = leadings.map((l) => b64(buildPacket(l)));
      const r = await fetch("/api/lan/send", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ip: this.lan.ip, command }) });
      if (!r.ok) throw new Error("Wi-Fi relay: " + ((await r.json().catch(() => ({}))).error || r.status));
    }
    // Every write goes through here: Wi-Fi first, then the Bluetooth link if
    // one is open. `leadings` are 19-byte leads (buildPacket adds the checksum).
    async _write(leadings) {
      if (this.lan) {
        try { await this._lanSend(leadings); return "wifi"; }
        catch (e) {
          bleLogEvent("wifi-error", { err: String((e && e.message) || e).slice(0, 80) });
          if (!this.writeChar) throw e;
        }
      }
      for (let i = 0; i < leadings.length; i++) {
        await this.send(leadings[i]);
        if (i < leadings.length - 1) await sleep(10);
      }
      return "bluetooth";
    }
    // Whether silent reconnect-on-load is even possible here. Brave and other
    // browsers lack getDevices(), so the UI can hint instead of failing silently.
    static autoReconnectSupported() {
      return !!(navigator.bluetooth && navigator.bluetooth.getDevices);
    }
    static storageKey(slot) { return slot ? LAST_DEVICE_KEY + "-" + slot : LAST_DEVICE_KEY; }
    static hasKnownDevice(slot) {
      try { return !!localStorage.getItem(GoveeDevice.storageKey(slot || 0)); } catch (e) { return false; }
    }
    // Pick a device via the browser chooser (requires a user gesture).
    // `excludeIds`: device ids already bound to another slot; picking one of
    // those is refused so both slots can't drive the same controller.
    async connect(excludeIds) {
      if (!navigator.bluetooth) {
        throw new Error("Web Bluetooth unavailable. Use Chrome/Edge (or enable the flag in Brave).");
      }
      const device = await navigator.bluetooth.requestDevice({
        acceptAllDevices: true,
        optionalServices: [SERVICE],
      });
      if (excludeIds && excludeIds.indexOf(device.id) >= 0) {
        throw new Error("That light is already connected as another slot. Pick the other one.");
      }
      await this._attach(device);
    }
    // Reconnect to the last granted device without showing the chooser (no user
    // gesture needed). Returns true if it connected, false if there's nothing to
    // reconnect to. Used to auto-connect on page load.
    async connectKnown() {
      if (!navigator.bluetooth || !navigator.bluetooth.getDevices) return false;
      let id = null;
      try { id = localStorage.getItem(GoveeDevice.storageKey(this.slot)); } catch (e) {}
      if (!id) return false;
      let devices = [];
      try { devices = await navigator.bluetooth.getDevices(); } catch (e) { return false; }
      const device = devices.find((d) => d.id === id);
      if (!device) return false;
      await this._attach(device);
      return true;
    }
    async _attach(device) {
      this.device = device;
      this._wantDisconnect = false;
      try { localStorage.setItem(GoveeDevice.storageKey(this.slot), device.id); } catch (e) {}
      // getDevices() returns the same BluetoothDevice across reconnects, so drop
      // any handler from a prior _attach before adding one — otherwise listeners
      // (and their _autoReconnect calls) accumulate on the long-lived device.
      if (this._onGattDisconnect) device.removeEventListener("gattserverdisconnected", this._onGattDisconnect);
      this._onGattDisconnect = () => {
        bleLogEvent("disconnect", { intentional: this._wantDisconnect });
        this.stopKeepAlive();
        this.writeChar = null;
        if (this.onDisconnect) this.onDisconnect(this._wantDisconnect);
        this._autoReconnect();
      };
      device.addEventListener("gattserverdisconnected", this._onGattDisconnect);
      bleLogEvent("attach", { name: device.name || "?" });
      await this._openGatt();
    }
    async _openGatt() {
      let server;
      // BLE on Windows often fails the first connect; retry a few times.
      for (let attempt = 1; attempt <= 4; attempt++) {
        try { server = await this.device.gatt.connect(); break; }
        catch (e) { bleLogEvent("gatt-fail", { attempt, err: String((e && e.message) || e).slice(0, 80) }); if (attempt === 4) throw e; await sleep(600); }
      }
      const svc = await server.getPrimaryService(SERVICE);
      this.writeChar = await svc.getCharacteristic(WRITE_CHAR);
      bleLogEvent("gatt-open");
      this.startKeepAlive();
    }
    // After an unexpected drop, keep retrying GATT (backoff) until it comes back
    // or the user disconnects on purpose.
    async _autoReconnect() {
      if (this._reconnecting || this._wantDisconnect) return;
      this._reconnecting = true;
      for (let n = 1; n <= 30 && !this._wantDisconnect; n++) {
        bleLogEvent("reconnect-try", { n });
        await sleep(Math.min(8000, 1000 * n));
        if (this._wantDisconnect) break;
        try {
          await this._openGatt();
          this._reconnecting = false;
          bleLogEvent("reconnect-ok", { n });
          if (this.onReconnect) this.onReconnect();
          return;
        } catch (e) { /* still down; keep trying */ }
      }
      this._reconnecting = false;
      if (!this._wantDisconnect) bleLogEvent("reconnect-giveup");
    }
    disconnect() {
      this._wantDisconnect = true;
      this.lan = null;
      this.stopKeepAlive();
      if (this.device && this.device.gatt) this.device.gatt.disconnect();
      this.writeChar = null;
    }
    // One Bluetooth packet, queued behind any write in flight.
    send(leading) {
      const run = this.chain.then(() => this.rawWrite(leading));
      this.chain = run.catch(() => {});
      return run;
    }
    async rawWrite(leading) {
      if (!this.writeChar) throw new Error("not connected");
      const pkt = buildPacket(leading);
      try {
        if (this.writeChar.writeValueWithoutResponse) {
          await this.writeChar.writeValueWithoutResponse(pkt);
        } else {
          await this.writeChar.writeValue(pkt);
        }
      } catch (e) {
        bleLogEvent("write-error", { err: String((e && e.message) || e).slice(0, 80) });
        throw e;
      }
    }
    async powerOn() {
      await this._write([[0x33, 0x01, 0x01]]);
    }
    async powerOff() {
      await this._write([[0x33, 0x01, 0x00]]);
    }
    async setScene(entries, opts) {
      const leadings = buildSceneLeadings(entries, opts);
      const startT = Date.now();
      bleLogEvent("scene-start", { pkts: leadings.length, segs: entries.length });
      this._sceneBusy = true;
      try {
        const via = await this._write(leadings.concat([COMMIT]));
        const ms = Date.now() - startT;
        bleRateSample(ms, leadings.length);
        bleLogEvent("scene-end", { ms, via });
      } catch (e) {
        bleLogEvent("scene-error", { ms: Date.now() - startT, err: String((e && e.message) || e).slice(0, 80) });
        throw e;
      } finally {
        this._sceneBusy = false;
      }
    }
    // Replay a captured on-device-animation scene: send its a3 chunks verbatim
    // (the same leading bytes the official app sent), then the commit. The
    // controller animates it itself, so this gives smooth, persistent motion
    // with no per-frame streaming. `pkts` is an array of 19-byte leadings.
    // `start` is the packet that switches the light to it: the DIY commit for
    // captured streams, or 33 05 04 <code> for a library scene.
    async replayScene(pkts, start) {
      const startT = Date.now();
      bleLogEvent("scene-start", { pkts: pkts.length, segs: 0 });
      this._sceneBusy = true;
      try {
        const via = await this._write(pkts.concat([start || COMMIT]));
        const ms = Date.now() - startT;
        bleRateSample(ms, pkts.length);
        bleLogEvent("scene-end", { ms, via });
      } catch (e) {
        bleLogEvent("scene-error", { ms: Date.now() - startT, err: String((e && e.message) || e).slice(0, 80) });
        throw e;
      } finally {
        this._sceneBusy = false;
      }
    }
    // Play a Govee library scene: upload its blob (if it has one; firmware
    // scenes like Sunrise are just the code) and start it by scene code.
    async playLibraryScene(code, bytes) {
      await this.replayScene(bytes && bytes.length ? buildSceneParamLeadings(bytes) : [], sceneModePacket(code));
    }
    startKeepAlive() {
      this.stopKeepAlive();
      // Every 5s, but never mid-scene: a keep-alive slotted between a multi-packet
      // setScene's chunks (they share this.chain) risks the controller
      // mis-assembling the scene, so skip the tick while a scene send is in flight.
      this.keepAlive = setInterval(() => {
        if (this._sceneBusy) { bleLogEvent("keepalive-skip"); return; }
        bleLogEvent("keepalive");
        this.send([0xaa, 0x01]).catch(() => {});
      }, 5000);
    }
    stopKeepAlive() {
      if (this.keepAlive) {
        clearInterval(this.keepAlive);
        this.keepAlive = null;
      }
    }
  }

  // ---- sampler.ts ----------------------------------------------------------
  // dims = { w, h, total, width, rows, orient, visualToLogical } supplied by caller.
  function rotate90(src, w, h) {
    const c = document.createElement("canvas");
    c.width = h;
    c.height = w;
    const ctx = c.getContext("2d");
    ctx.translate(c.width / 2, c.height / 2);
    ctx.rotate(Math.PI / 2);
    ctx.drawImage(src, -w / 2, -h / 2, w, h);
    return c;
  }

  function sampleSource(src, sw, sh, o) {
    const d = o.dims;
    const w = d.w, h = d.h, total = d.total, width = d.width, rows = d.rows, orient = d.orient;
    const visualToLogical = d.visualToLogical;

    let source = src;
    if (o.rotate) {
      source = rotate90(src, sw, sh);
      const t = sw; sw = sh; sh = t;
    }

    const cv = document.createElement("canvas");
    cv.width = w;
    cv.height = h;
    const ctx = cv.getContext("2d");
    ctx.filter = "saturate(" + o.adjust.sat + "%) brightness(" + o.adjust.bright + "%) contrast(" + o.adjust.contrast + "%)";
    if (o.fit === "stretch") {
      ctx.drawImage(source, 0, 0, w, h);
    } else {
      const scale = o.fit === "cover" ? Math.max(w / sw, h / sh) : Math.min(w / sw, h / sh);
      const dw = sw * scale;
      const dh = sh * scale;
      ctx.drawImage(source, (w - dw) / 2, (h - dh) / 2, dw, dh);
    }

    const data = ctx.getImageData(0, 0, w, h).data;
    const colors = new Array(total).fill(null);
    for (let vy = 0; vy < h; vy++) {
      for (let vx = 0; vx < w; vx++) {
        const logical = visualToLogical(vx, vy, width, rows, orient);
        if (logical >= total) continue;
        const i = (vy * w + vx) * 4;
        if (data[i + 3] < 16) continue;
        const hx = (x) => x.toString(16).padStart(2, "0");
        colors[logical] = "#" + hx(data[i]) + hx(data[i + 1]) + hx(data[i + 2]);
      }
    }
    return colors;
  }

  // ---- pure helpers (color / grid math / palette / shapes) -----------------
  // Extracted from the UI component so they can be unit-tested in isolation and
  // reused. The component keeps thin wrappers that delegate here, so its call
  // sites are unchanged. These are all pure: no DOM, no component state.
  function hexToRgb(hex) {
    return [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
  }
  function hslHex(h, s, l) {
    const a = s * Math.min(l, 1 - l);
    const f = (n) => { const k = (n + h * 12) % 12; const c = l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)); return Math.round(255 * c).toString(16).padStart(2, "0"); };
    return "#" + f(0) + f(8) + f(4);
  }
  function dim(hex, t) {
    const [r, g, b] = hexToRgb(hex);
    return "#" + [r, g, b].map((x) => Math.round(x * t).toString(16).padStart(2, "0")).join("");
  }
  function lerpHex(a, b, t) {
    const x = hexToRgb(a), y = hexToRgb(b);
    const m = (i) => Math.round(x[i] + (y[i] - x[i]) * t).toString(16).padStart(2, "0");
    return "#" + m(0) + m(1) + m(2);
  }
  // Split a color into a full-value "base" hue + a 0..1 value (brightness):
  // scale the brightest channel up to 255 for the base, and report that channel
  // as the value. A dark/muddy pick (e.g. a dim brown-red) becomes a vivid base
  // color plus a low brightness, matching the app's color-plus-brightness model.
  // base × value reproduces the original color closely (within 8-bit rounding).
  function decomposeColor(hex) {
    const [r, g, b] = hexToRgb(hex);
    const m = Math.max(r, g, b);
    if (m === 0) return { base: "#000000", value: 0 };
    const s = 255 / m;
    const h2 = (x) => Math.min(255, Math.round(x * s)).toString(16).padStart(2, "0");
    return { base: "#" + h2(r) + h2(g) + h2(b), value: m / 255 };
  }
  // RGB -> HSL (all 0..1).
  function rgbToHsl(r, g, b) {
    r /= 255; g /= 255; b /= 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    const l = (max + min) / 2;
    let h = 0, s = 0;
    if (max !== min) {
      const dd = max - min;
      s = l > 0.5 ? dd / (2 - max - min) : dd / (max + min);
      if (max === r) h = (g - b) / dd + (g < b ? 6 : 0);
      else if (max === g) h = (b - r) / dd + 2;
      else h = (r - g) / dd + 4;
      h /= 6;
    }
    return [h, s, l];
  }
  // Rotate a color's hue by `delta` (0..1 around the wheel), keeping its
  // saturation and lightness. Used for the in-place Gradient color cycle: each
  // dot changes color where it sits, nothing moves.
  function hueRotate(hex, delta) {
    const [r, g, b] = hexToRgb(hex);
    const [h, s, l] = rgbToHsl(r, g, b);
    return hslHex((h + delta) % 1, s, l);
  }

  // Section/grid layout math. A "logical" index is position along the strip;
  // "visual" is on-screen (vx,vy); "physical" is the wired LED order.
  function totalSegments(sections) { return sections.reduce((a, s) => a + s.length, 0); }
  function gridWidth(total, rows) { return Math.max(1, Math.ceil(total / Math.max(1, rows))); }
  function gridDims(width, rows, transpose) { return transpose ? { w: rows, h: width } : { w: width, h: rows }; }
  function visualToLogical(vx, vy, width, rows, o) {
    const d = gridDims(width, rows, o.transpose);
    const x = o.flipH ? d.w - 1 - vx : vx;
    const y = o.flipV ? d.h - 1 - vy : vy;
    const col = o.transpose ? y : x;
    const row = o.transpose ? x : y;
    return col * rows + row;
  }
  function localPhysical(p, s, rows) {
    if (s.serpentine && rows > 0) {
      // A zigzag reverses every other run. The last run can be shorter than the
      // rest (45 dots at 4 a run), so reverse within its own length; using the
      // full run length sent its dots past the end of the strand.
      const run = Math.floor(p / rows), pos = p % rows;
      const runLen = Math.min(rows, s.length - run * rows);
      if (run % 2 === 1) p = run * rows + (runLen - 1 - pos);
    }
    if (s.reversed) p = s.length - 1 - p;
    return p;
  }
  // `lights` (optional): per-light layout; when given, a section's serpentine run
  // length is its own light's `rows`, so lights can have different run lengths.
  // Without it the behaviour is the original single-`rows` one.
  function logicalToPhysical(p, sections, rows, lights) {
    let offset = 0;
    for (const s of sections) {
      if (p < offset + s.length) {
        const l = lights && lights[s.dev || 0];
        return offset + localPhysical(p - offset, s, s.rows ? s.rows : (l && l.rows ? l.rows : rows));
      }
      offset += s.length;
    }
    return p;
  }
  function sectionOfLogical(p, sections) {
    let offset = 0;
    for (let i = 0; i < sections.length; i++) { if (p < offset + sections[i].length) return i; offset += sections[i].length; }
    return Math.max(0, sections.length - 1);
  }
  // Which controller owns each global physical segment. Sections carry a `dev`
  // slot (0 or 1; missing = 0, so pre-multi-light layouts are unchanged). The
  // global physical index space stays one flat run over all sections, so the
  // existing logical→physical calibration math is untouched; this just splits
  // that run into per-device scenes, each indexed from 0 the way the controller
  // expects. Returns { owner: [{dev, idx}] per global physical index, totals:
  // segments per device, devs: sorted list of device slots in use }.
  function deviceLayout(sections) {
    const owner = [], totals = {};
    for (const s of sections) {
      const dev = s.dev || 0;
      if (totals[dev] == null) totals[dev] = 0;
      for (let i = 0; i < s.length; i++) owner.push({ dev, idx: totals[dev]++ });
    }
    const devs = Object.keys(totals).map(Number).sort((a, b) => a - b);
    return { owner, totals, devs };
  }
  // ---- section blocks: where each strand hangs on the shared canvas ----------
  // The physical unit is the STRAND (a section: one wire run of the controller).
  // Each section is a rectangular block with its own run length `rows`,
  // orientation, and position; its logical run wraps into a local grid exactly
  // as the whole canvas used to. The canvas is the bounding box of all blocks;
  // a cell outside every block is "no segment". Sections keep wire order in
  // the array (grouped by light), so global logical index == wire order and the
  // existing physical mapping is untouched; only WHERE a section is drawn moves.
  const DEFAULT_GEOM = { x: 0, y: 0, rows: 11, transpose: false, flipH: false, flipV: false };
  function sectionGeom(sec) {
    const g = Object.assign({}, DEFAULT_GEOM);
    for (const k of Object.keys(DEFAULT_GEOM)) if (sec[k] != null) g[k] = sec[k];
    return g;
  }
  // ---- strand wiring, the way LED tools describe it -------------------------
  // WLED and xLights describe a panel by where its first LED is, whether runs go
  // up/down or across, and whether it zigzags. These helpers translate between
  // that and the stored fields (rows = dots per run, transpose/flipH/flipV), so
  // the Calibrate card has exactly one control per physical fact.
  //
  // Block-local cell {x, y} of every dot, in wire order (the order the
  // controller numbers them).
  function strandCells(sec) {
    const g = sectionGeom(sec), rows = Math.max(1, g.rows | 0);
    const block = layoutBlocks([Object.assign({}, sec, { x: 0, y: 0 })])[0];
    const cells = new Array(sec.length);
    for (let p = 0; p < sec.length; p++) {
      const c = logicalToCanvas(p, [block]);
      cells[localPhysical(p, sec, rows)] = { x: c.vx, y: c.vy };
    }
    return { cells, w: block.w, h: block.h };
  }
  // { corner: "tl"|"tr"|"bl"|"br", across, snake } as seen on the canvas.
  function strandWiring(sec) {
    const { cells, w, h } = strandCells(sec);
    const a = cells[0] || { x: 0, y: 0 }, b = cells[1] || a;
    const corner = (a.y > (h - 1) / 2 ? "b" : "t") + (a.x > (w - 1) / 2 ? "r" : "l");
    return { corner, across: b.y === a.y && b.x !== a.x, snake: !!sec.serpentine };
  }
  // Fields for a wiring choice. Runs go down columns from the top-left unless
  // transposed (across rows); the flips move the first dot to its corner.
  function wiringFields(corner, across, snake) {
    return { transpose: !!across, flipH: corner[1] === "r", flipV: corner[0] === "b", serpentine: !!snake, reversed: false };
  }
  // Older saves also used `reversed`, which describes the same wirings a second
  // way. Rewrite such a strand to the one-way form when an exact equivalent
  // exists (same dot in every cell), so the card's controls read true.
  function canonicalStrand(sec) {
    if (!sec.reversed) return sec;
    const want = JSON.stringify(strandCells(sec).cells);
    for (const corner of ["tl", "tr", "bl", "br"]) for (const across of [false, true]) {
      const cand = Object.assign({}, sec, wiringFields(corner, across, sec.serpentine));
      if (JSON.stringify(strandCells(cand).cells) === want) return cand;
    }
    return sec;
  }
  // The whole strand turned 90° clockwise on the canvas: its top edge becomes
  // its right edge, wiring and all.
  function rotateStrand(sec) {
    const g = sectionGeom(sec);
    return Object.assign({}, sec, { transpose: !g.transpose, flipH: !g.flipV, flipV: !!g.flipH });
  }
  // Stable regroup so every light's sections are contiguous, in light order.
  function sectionsGroupedByDev(sections) {
    return sections.map((s, i) => ({ s, i })).sort((a, b) => ((a.s.dev || 0) - (b.s.dev || 0)) || (a.i - b.i)).map((x) => x.s);
  }
  // One block per section, in array (wire) order:
  // { sec, dev, x, y, w, h, width, rows, orient, offset, total }.
  // `offset` is the section's first global logical index; `width` its local
  // column count. A section with no saved position is placed just right of the
  // previous block (touching), so an un-positioned layout reads left to right.
  function layoutBlocks(sections) {
    const out = [];
    let offset = 0, cx = 0;
    sections.forEach((sec, i) => {
      const g = sectionGeom(sec);
      const rows = Math.max(1, g.rows | 0);
      const width = gridWidth(sec.length, rows);
      const d = gridDims(width, rows, !!g.transpose);
      const placed = sec.x != null && sec.y != null;
      const x = placed ? Math.max(0, g.x | 0) : cx, y = placed ? Math.max(0, g.y | 0) : 0;
      out.push({ sec: i, dev: sec.dev || 0, x, y, w: d.w, h: d.h, width, rows, orient: { transpose: !!g.transpose, flipH: !!g.flipH, flipV: !!g.flipV }, offset, total: sec.length });
      offset += sec.length;
      cx = Math.max(cx, x + d.w);
    });
    return out;
  }
  function canvasDims(blocks) {
    let w = 1, h = 1;
    for (const b of blocks) { w = Math.max(w, b.x + b.w); h = Math.max(h, b.y + b.h); }
    return { w, h };
  }
  // Overlaps resolve to the earliest section.
  function blockAt(vx, vy, blocks) {
    for (const b of blocks) if (vx >= b.x && vx < b.x + b.w && vy >= b.y && vy < b.y + b.h) return b;
    return null;
  }
  // Canvas cell → global logical index, or `totalAll` (sentinel: no segment here).
  function canvasToLogical(vx, vy, blocks, totalAll) {
    const b = blockAt(vx, vy, blocks);
    if (!b) return totalAll;
    const local = visualToLogical(vx - b.x, vy - b.y, b.width, b.rows, b.orient);
    return local < b.total ? b.offset + local : totalAll;
  }
  // Exact inverse of canvasToLogical for every existing logical index, else null.
  function logicalToCanvas(logical, blocks) {
    for (const b of blocks) {
      if (logical < b.offset || logical >= b.offset + b.total) continue;
      const local = logical - b.offset;
      const col = Math.floor(local / b.rows), row = local % b.rows;
      let x = b.orient.transpose ? row : col, y = b.orient.transpose ? col : row;
      if (b.orient.flipH) x = b.w - 1 - x;
      if (b.orient.flipV) y = b.h - 1 - y;
      return { vx: b.x + x, vy: b.y + y };
    }
    return null;
  }

  // Split a flat per-global-physical-segment color array (null = off) into one
  // scene per controller. Each light picks its OWN most-common color as the
  // background (unlisted segments are painted bg by the device, so they cost
  // zero bytes) and lists the rest with device-local indices. Invariants that
  // keep a single light's bytes identical to the original one-scene encoder:
  // the histogram and the entry list both walk ascending GLOBAL index within a
  // device (ties resolve to the first-seen color), and nothing device-specific
  // enters the payload — which link a scene is written to is the identity.
  // Returns [{ dev, entries, bg, total }] in ascending dev order.
  function splitScenes(phys, sections) {
    const OFF = [1, 1, 1];
    const layout = deviceLayout(sections);
    const total = layout.owner.length;
    const key = (rgb) => (rgb ? rgb[0] + "," + rgb[1] + "," + rgb[2] : "off");
    return layout.devs.map((dev) => {
      const count = new Map();
      for (let g = 0; g < total; g++) { if (layout.owner[g].dev !== dev) continue; const k = key(phys[g]); count.set(k, (count.get(k) || 0) + 1); }
      let bgKey = "off", bgN = -1;
      for (const [k, n] of count) { if (n > bgN) { bgN = n; bgKey = k; } }
      const bg = bgKey === "off" ? OFF : bgKey.split(",").map(Number);
      const entries = [];
      for (let g = 0; g < total; g++) {
        const o = layout.owner[g];
        if (o.dev !== dev) continue;
        if (key(phys[g]) === bgKey) continue; // covered by the background, sent for free
        const rgb = phys[g] || OFF;
        entries.push({ seg: o.idx, r: rgb[0], g: rgb[1], b: rgb[2] });
      }
      return { dev, entries, bg, total: layout.totals[dev] };
    });
  }

  // Snap an arbitrary color to the nearest approved color. Distance uses the
  // "redmean" weighting so matches look right to the eye, not just numerically.
  // Pass null/empty palette to disable snapping (returns the input unchanged).
  function nearestPalette(hex, palette) {
    if (!palette || !palette.length) return hex;
    const [r, g, b] = hexToRgb(hex);
    let best = palette[0], bestD = Infinity;
    for (const p of palette) {
      const [pr, pg, pb] = hexToRgb(p);
      const rm = (r + pr) / 2, dr = r - pr, dg = g - pg, db = b - pb;
      const dist = (2 + rm / 256) * dr * dr + 4 * dg * dg + (2 + (255 - rm) / 256) * db * db;
      if (dist < bestD) { bestD = dist; best = p; }
    }
    return best;
  }
  function snapColors(colors, palette) {
    if (!palette || !palette.length) return colors;
    return colors.map((c) => (c ? nearestPalette(c, palette) : c));
  }

  // Visual cells covered by a line (Bresenham) or rectangle outline from a→b.
  function shapeCells(a, b, kind) {
    const out = [];
    if (kind === "line") {
      let x0 = a.vx, y0 = a.vy; const x1 = b.vx, y1 = b.vy;
      const dx = Math.abs(x1 - x0), dy = -Math.abs(y1 - y0);
      const sx = x0 < x1 ? 1 : -1, sy = y0 < y1 ? 1 : -1; let err = dx + dy;
      for (;;) { out.push({ vx: x0, vy: y0 }); if (x0 === x1 && y0 === y1) break; const e2 = 2 * err; if (e2 >= dy) { err += dy; x0 += sx; } if (e2 <= dx) { err += dx; y0 += sy; } }
    } else {
      const x0 = Math.min(a.vx, b.vx), x1 = Math.max(a.vx, b.vx), y0 = Math.min(a.vy, b.vy), y1 = Math.max(a.vy, b.vy);
      for (let x = x0; x <= x1; x++) { out.push({ vx: x, vy: y0 }); out.push({ vx: x, vy: y1 }); }
      for (let y = y0; y <= y1; y++) { out.push({ vx: x0, vy: y }); out.push({ vx: x1, vy: y }); }
    }
    return out;
  }

  window.CG = {
    GoveeDevice, buildSceneLeadings, decodeSceneLeadings, decodeParametricScene, buildPacket, COMMIT, sampleSource,
    b64ToBytes, parseSceneParam, buildSceneParam, layerToSpec, specToLayer, buildRecipe, previewRecipe, recolorScene, sceneSpeedLevels, setSceneSpeed, buildSceneParamLeadings, sceneModePacket,
    hexToRgb, hslHex, dim, lerpHex, decomposeColor, hueRotate,
    strandCells, strandWiring, wiringFields, canonicalStrand, rotateStrand,
    totalSegments, gridWidth, gridDims, visualToLogical, localPhysical, logicalToPhysical, sectionOfLogical, deviceLayout, splitScenes, sectionsGroupedByDev, sectionGeom, layoutBlocks, canvasDims, blockAt, canvasToLogical, logicalToCanvas,
    nearestPalette, snapColors, shapeCells,
    bleLog: bleLogText, bleLogClear, bleLogEvent, bleRate,
  };
})();
