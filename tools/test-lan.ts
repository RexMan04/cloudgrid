// Guards on the Wi-Fi relay (server/lan.ts): commands only go to private LAN
// addresses, and only as base64 20-byte packets. No network access.
//
// Run: bun tools/test-lan.ts
import { isPrivateIp, validCommand } from "../server/lan.ts";

let pass = 0, fail = 0;
const check = (name: string, got: boolean, want: boolean) => {
  if (got === want) pass++;
  else { fail++; console.log("FAIL", name, "got", got, "want", want); }
};

for (const ip of ["192.168.0.239", "10.0.0.5", "172.16.1.1", "172.31.255.255"]) check(ip, isPrivateIp(ip), true);
for (const ip of ["8.8.8.8", "172.32.0.1", "127.0.0.1", "192.168.0.256", "239.255.255.250", "localhost", "", "192.168.0.1:4003"]) check(ip, isPrivateIp(ip), false);

const pkt = Buffer.from(new Uint8Array(20).fill(0x33)).toString("base64");
check("one packet", validCommand([pkt]), true);
check("scene-sized", validCommand(new Array(30).fill(pkt)), true);
check("empty", validCommand([]), false);
check("too many", validCommand(new Array(65).fill(pkt)), false);
check("short packet", validCommand([Buffer.from(new Uint8Array(19)).toString("base64")]), false);
check("not base64", validCommand(["{\"msg\":1}"]), false);
check("not a list", validCommand(pkt), false);

console.log(`lan tests: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
