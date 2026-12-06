// Library scenes (scenes.ts in web/cloudgrid-core.js): every scene blob in
// web/govee-scenes.js must parse into layers and rebuild byte-for-byte, the a3
// stream must match what the Govee app sent in the June captures, and recolor /
// speed edits must only touch the bytes they mean to. No network, no lights.
//
// Run: bun tools/test-scenes.ts
(globalThis as any).window = globalThis;
(0, eval)(await Bun.file(new URL("../web/cloudgrid-core.js", import.meta.url)).text());
(0, eval)(await Bun.file(new URL("../web/govee-scenes.js", import.meta.url)).text());
const capText = await Bun.file(new URL("../web/captured-scenes.js", import.meta.url)).text();
const CAPTURED = JSON.parse(capText.slice(capText.indexOf("["), capText.lastIndexOf("]") + 1));
const CG = (globalThis as any).CG;
const LIB = (globalThis as any).CG_LIBRARY as { name: string; code: number; param: string; speed: any[] | null }[];

let pass = 0, fail = 0;
const check = (name: string, ok: boolean) => { if (ok) pass++; else { fail++; console.log("FAIL", name); } };
const same = (a: number[], b: number[]) => a.length === b.length && a.every((v, i) => v === b[i]);

check("library has scenes", LIB.length > 50);
for (const s of LIB) {
  if (!s.param) continue;
  const bytes = CG.b64ToBytes(s.param);
  const layers = CG.parseSceneParam(bytes);
  check(s.name + " parses", !!layers);
  if (!layers) continue;
  check(s.name + " round-trips", same(CG.buildSceneParam(layers), bytes));
  check(s.name + " spec round-trips", same(CG.buildSceneParam(layers.map((l: any) => CG.specToLayer(CG.layerToSpec(l)))), bytes));

  // Recolor touches only color bytes: same length, same layer shapes.
  const re = CG.buildSceneParam(CG.recolorScene(layers, [[255, 0, 0], [0, 0, 255]]));
  check(s.name + " recolor keeps length", re.length === bytes.length);
  const reLayers = CG.parseSceneParam(re);
  check(s.name + " recolor keeps black and grey", reLayers.every((ly: any, i: number) => ly.color.colors.every((c: number[], k: number) => {
    const o = layers[i].color.colors[k], mx = Math.max(...o), mn = Math.min(...o);
    return mx < 8 || (mx - mn) / mx < 0.2 ? same(c, o) : true;
  })));

  // Speed: each level only changes speed bytes, and the default level is the
  // library's own bytes for page 0's color/move fields when they're listed.
  if (s.speed) {
    const n = CG.sceneSpeedLevels(s.speed);
    check(s.name + " has speed levels", n >= 2);
    for (let i = 0; i < n; i++) {
      const sp = CG.buildSceneParam(CG.setSceneSpeed(layers, s.speed, i));
      const diff = sp.filter((v: number, k: number) => v !== bytes[k]).length;
      check(s.name + " speed " + i + " keeps length", sp.length === bytes.length && diff <= 4 * layers.length);
    }
  }

  // The a3 stream: header [01, count, 02], 17 payload bytes a packet, last index ff.
  const leads = CG.buildSceneParamLeadings(bytes);
  check(s.name + " stream fits one Wi-Fi datagram", leads.length + 1 <= 64);
  check(s.name + " stream header", leads[0][2] === 1 && leads[0][3] === leads.length && leads[0][4] === 2 && leads.at(-1)[1] === 0xff);
}

// Captured from the Govee app in June: Night (12168) and the Universe variant
// were sent as exactly these a3 streams, followed by 33 05 04 <code>.
const byName = (n: string) => LIB.find((s) => s.name === n)!;
for (const [label, name] of [["Universe", "Night"], ["Blue/white/pink", "Universe"]] as const) {
  const cap = CAPTURED.find((c: any) => c.label === label);
  const built = CG.buildSceneParamLeadings(CG.b64ToBytes(byName(name).param));
  check(`${name} matches the app's capture`, cap && cap.pkts.length === built.length && cap.pkts.every((p: number[], i: number) => same(p, built[i])));
}
// Custom recipes: every one encodes to a recipe the parser accepts, fits one
// datagram, and Backward changes the bytes for the ones that move.
for (const id of ["comet", "twinkle", "chase", "flow", "wave", "breathe"]) {
  for (const colors of [[[255, 0, 0]], [[255, 0, 0], [0, 0, 255], [0, 255, 0], [255, 255, 0], [255, 0, 255], [0, 255, 255]]]) {
    const fwd = CG.buildSceneParam(CG.buildRecipe(id, colors, { speed: 50 }));
    check(`${id} (${colors.length} colours) parses`, !!CG.parseSceneParam(fwd));
    check(`${id} fits one datagram`, CG.buildSceneParamLeadings(fwd).length + 1 <= 64);
    for (const sp of [1, 100]) check(`${id} speed ${sp} parses`, !!CG.parseSceneParam(CG.buildSceneParam(CG.buildRecipe(id, colors, { speed: sp }))));
    if (["comet", "chase", "flow", "wave"].includes(id)) check(`${id} backward differs`, !same(fwd, CG.buildSceneParam(CG.buildRecipe(id, colors, { speed: 50, reverse: true }))));
  }
}
// The grid preview's emulator: a full strand of valid colors at any time, and
// the comet really moves (its head is somewhere else a few steps later).
for (const id of ["comet", "twinkle", "chase", "flow", "wave", "breathe"]) {
  for (const t of [0, 0.7, 3.1, 60]) {
    const f = CG.previewRecipe(id, [[255, 0, 0], [0, 0, 255]], { speed: 50 }, 45, t);
    check(`${id} preview at ${t}s`, Array.isArray(f) && f.length === 45 && f.every((c: number[]) => c.length === 3 && c.every((v) => v >= 0 && v <= 255)));
  }
}
const head = (t: number) => { const f = CG.previewRecipe("comet", [[255, 0, 0]], { speed: 50 }, 45, t); return f.findIndex((c: number[]) => c[0] === 255); };
check("comet head moves", head(0) !== head(2));
check("comet backward runs the other way", CG.previewRecipe("comet", [[255, 0, 0]], { speed: 50, reverse: true }, 45, 0)[44 - 9][0] === 255);
check("unknown recipe", CG.buildRecipe("nope", [[1, 2, 3]]) === null);
check("scene start packet", same(CG.sceneModePacket(12180), [0x33, 0x05, 0x04, 0x94, 0x2f]));

console.log(`scene tests: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
