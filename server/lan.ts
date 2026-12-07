// Govee LAN relay: Wi-Fi control of the lights without the Govee cloud.
//
// A browser can't send UDP, so the page posts here and this process talks to
// the lights. Govee's LAN protocol is JSON over UDP: discovery is a multicast
// "scan" to 239.255.255.250:4001 with replies on :4002; commands go to the
// light's IP on :4003. "ptReal" carries the same 20-byte packets the Bluetooth
// path writes (base64), so a whole multi-packet scene is ONE datagram and none
// of the per-write Bluetooth pacing applies. Learned from the Govee Home app
// (CmdPtReal wraps BLE packets) and verified on the H703B ceiling.
//
// Only reachable on a private network: Railway can't see 192.168.x, so there
// the page falls back to Bluetooth.

const SCAN_ADDR = "239.255.255.250";
const SCAN_PORT = 4001, REPLY_PORT = 4002, CMD_PORT = 4003;

export type LanLight = { ip: string; device: string; sku: string; ble: string };

// Commands only ever go to a private IPv4 address, so this endpoint can't be
// pointed at the internet.
export function isPrivateIp(ip: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if (m.slice(1).some((x) => Number(x) > 255)) return false;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

type Udp = Bun.udp.Socket<"buffer">;
// A send to a light that is off or gone can come back as ICMP "port
// unreachable", which Bun raises on the socket as ECONNREFUSED. Without an
// error handler that is an uncaught exception and kills the whole server, so
// log it and keep going: UDP sends are fire-and-forget anyway.
// Bun 1.3 passes the error first, despite the typings, so take whichever argument is an Error.
const onUdpError = (...args: unknown[]) => {
  const err = args.find((a) => a instanceof Error) as (Error & { code?: string }) | undefined;
  console.warn("Wi-Fi relay:", err ? err.code || err.message : "socket error");
};
let tx: Udp | null = null;
async function sender(): Promise<Udp> {
  tx ??= await Bun.udpSocket({ socket: { error: onUdpError } });
  return tx;
}

// Replies to :4002 arrive on one shared listener; a scan or status request
// registers a handler for as long as it waits.
type Handler = (data: any, from: string) => void;
const handlers = new Set<Handler>();
let rx: Udp | null = null;
async function listen() {
  rx ??= await Bun.udpSocket({
    port: REPLY_PORT,
    socket: {
      data(_s, buf, _port, from) {
        let msg: any;
        try { msg = JSON.parse(buf.toString()).msg; } catch { return; }
        for (const h of handlers) h(msg, from);
      },
      error: onUdpError,
    },
  });
}

// Discovery. UDP replies get lost, so the scan goes out three times. `ble` is
// the last two bytes of the device id, the same 4 hex digits as the light's
// Bluetooth name (Govee_H703B_642D), so the two transports can be matched.
export async function scan(waitMs = 1500): Promise<LanLight[]> {
  await listen();
  const found = new Map<string, LanLight>();
  const h: Handler = (msg) => {
    const d = msg && msg.cmd === "scan" && msg.data;
    if (!d || !d.ip || !d.device || !/^H703/i.test(String(d.sku))) return;
    const ble = String(d.device).split(":").slice(-2).join("").toUpperCase();
    found.set(d.device, { ip: d.ip, device: d.device, sku: d.sku, ble });
  };
  handlers.add(h);
  const s = await sender();
  const req = JSON.stringify({ msg: { cmd: "scan", data: { account_topic: "reserve" } } });
  for (let i = 0; i < 3; i++) { s.send(req, SCAN_PORT, SCAN_ADDR); await Bun.sleep(waitMs / 3); }
  handlers.delete(h);
  return [...found.values()].sort((a, b) => a.ble.localeCompare(b.ble));
}

// The light's own report of power, brightness and color. Resolves null if it
// doesn't answer, which is how the page tells a reachable light from a gone one.
export async function status(ip: string, waitMs = 1200): Promise<unknown | null> {
  await listen();
  const s = await sender();
  return new Promise((resolve) => {
    const h: Handler = (msg, from) => {
      if (from !== ip || !msg || msg.cmd !== "devStatus") return;
      done(msg.data);
    };
    const timer = setTimeout(() => done(null), waitMs);
    function done(v: unknown) { clearTimeout(timer); handlers.delete(h); resolve(v); }
    handlers.add(h);
    s.send(JSON.stringify({ msg: { cmd: "devStatus", data: {} } }), CMD_PORT, ip);
  });
}

// Send 20-byte packets (base64) as one ptReal datagram. UDP has no
// acknowledgement, so success means "sent", not "shown on the ceiling".
export async function sendPackets(ip: string, command: string[]): Promise<void> {
  const s = await sender();
  s.send(JSON.stringify({ msg: { cmd: "ptReal", data: { command } } }), CMD_PORT, ip);
}

// A ptReal body from the page: a non-empty list of base64 strings that each
// decode to exactly one 20-byte packet. A full H703B scene is under 30.
export function validCommand(command: unknown): command is string[] {
  return Array.isArray(command) && command.length > 0 && command.length <= 64 &&
    command.every((c) => typeof c === "string" && /^[A-Za-z0-9+/]{27}=$/.test(c));
}
