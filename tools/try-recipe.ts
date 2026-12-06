// Send one scene recipe straight to one light over Wi-Fi, for ceiling tests.
// The other lights are switched off so only one is lit (Kaden can't tell the
// lights apart by suffix). No browser, no server needed.
//
//   bun tools/try-recipe.ts 1F5C rainbow --speed 50 [--reverse] [--keep-others]
//   bun tools/try-recipe.ts 1F5C '[{"area":{"mode":0,"b":4},...}]'   raw layer specs
//   bun tools/try-recipe.ts all rainbow                               every light
//   bun tools/try-recipe.ts all on|off                                power
//
// Recipes take colours from --colors ff0000,00ff00 (default: red, blue).
import { scan, sendPackets } from "../server/lan.ts";

(globalThis as any).window = globalThis;
(0, eval)(await Bun.file(new URL("../web/cloudgrid-core.js", import.meta.url)).text());
const CG = (globalThis as any).CG;

const args = process.argv.slice(2);
const flag = (n: string) => args.includes("--" + n);
const opt = (n: string, d: string) => { const i = args.indexOf("--" + n); return i >= 0 ? args[i + 1] : d; };
const [target, what] = args;
if (!target || !what) { console.log("usage: bun tools/try-recipe.ts <suffix|all> <recipe|json|on|off> [--speed N] [--reverse] [--colors hex,hex] [--keep-others]"); process.exit(1); }

const lights = await scan(1500);
const pick = target === "all" ? lights : lights.filter((l) => l.ble === target.toUpperCase());
if (!pick.length) { console.log("light not found; seen:", lights.map((l) => l.ble).join(" ")); process.exit(1); }

const b64 = (p: number[]) => Buffer.from(CG.buildPacket(p)).toString("base64");
const udp = await Bun.udpSocket({});
const turn = (ip: string, on: boolean) => udp.send(JSON.stringify({ msg: { cmd: "turn", data: { value: on ? 1 : 0 } } }), 4003, ip);

if (what === "on" || what === "off") {
  for (const l of pick) turn(l.ip, what === "on");
  console.log(what, pick.map((l) => l.ble).join(" "));
  process.exit(0);
}

const colors = opt("colors", "ff0000,0000ff").split(",").map((h) => CG.hexToRgb("#" + h));
const layers = what.trim().startsWith("[")
  ? JSON.parse(what).map(CG.specToLayer)
  : CG.buildRecipe(what, colors, { speed: Number(opt("speed", "50")), reverse: flag("reverse"), steps: Number(opt("steps", "0")) || undefined });
if (!layers) { console.log("unknown recipe", what); process.exit(1); }
const bytes = CG.buildSceneParam(layers);
const pkts = CG.buildSceneParamLeadings(bytes).concat([CG.sceneModePacket(9999)]);

if (!flag("keep-others")) for (const l of lights) if (!pick.includes(l)) turn(l.ip, false);
for (const l of pick) { turn(l.ip, true); await Bun.sleep(150); await sendPackets(l.ip, pkts.map(b64)); }
console.log(`sent ${pkts.length} packets (${bytes.length} bytes) to ${pick.map((l) => l.ble).join(" ")}`);
for (const l of layers) console.log("  ", JSON.stringify(CG.layerToSpec(l)));
process.exit(0);
