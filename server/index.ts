// CloudGrid server. One Bun process that serves the static frontend and the
// AI pattern generator. The AI key stays here, server-side; the browser only
// sends a prompt + grid size. Bun auto-loads .env.

import { join, normalize, sep } from "node:path";
import { generatePattern, generateAnimation } from "./ai.ts";
import { scan, status, sendPackets, isPrivateIp, validCommand } from "./lan.ts";

const WEB_DIR = join(import.meta.dir, "..", "web");
const PORT = Number(process.env.PORT ?? 8787);
const HOST = process.env.GOVEE_HOST ?? "127.0.0.1";
// Wi-Fi control only when this server runs on the lights' own network, which
// is the loopback default. A public deploy (Railway binds 0.0.0.0) can't reach
// them anyway and must not become a UDP sender, so there the page uses Bluetooth.
const LAN = HOST === "127.0.0.1" || HOST === "localhost" || process.env.CLOUDGRID_LAN === "1";

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const server = Bun.serve({
  port: PORT,
  // Bind to loopback by default. This server exists to keep the AI key
  // server-side; binding to 0.0.0.0 (Bun's default) would turn it into an
  // unauthenticated, key-spending generation proxy for the whole LAN. Set
  // GOVEE_HOST=0.0.0.0 explicitly only if you really want network access.
  hostname: HOST,
  async fetch(req) {
    const url = new URL(req.url);

    // POST /api/generate: AI pattern generator. Body: {prompt, width, height, palette?}.
    if (url.pathname === "/api/generate" && req.method === "POST") {
      try {
        const body = (await req.json()) as { prompt?: string; width?: number; height?: number; palette?: unknown; animated?: boolean; frames?: number };
        const w = Math.max(1, Math.min(64, Number(body.width) || 8));
        const h = Math.max(1, Math.min(45, Number(body.height) || 11));
        // Optional approved-colors palette: snap-guide for the model. Keep only
        // valid #rrggbb strings so a malformed body can't reach the prompt.
        const palette = Array.isArray(body.palette)
          ? body.palette.filter((c): c is string => typeof c === "string" && /^#[0-9a-fA-F]{6}$/.test(c))
          : null;
        const desc = String(body.prompt ?? "");
        if (body.animated) {
          const frames = await generateAnimation(desc, w, h, Number(body.frames) || 8, palette);
          return json({ frames });
        }
        const grid = await generatePattern(desc, w, h, palette);
        return json({ grid });
      } catch (err) {
        return json({ error: String(err instanceof Error ? err.message : err) }, 500);
      }
    }

    // Wi-Fi relay (server/lan.ts). GET scan lists the H703 lights on the LAN;
    // POST send relays one scene's packets; POST status asks a light if it's there.
    if (LAN && url.pathname === "/api/lan/scan" && req.method === "GET") {
      return json({ lights: await scan() });
    }
    if (LAN && (url.pathname === "/api/lan/send" || url.pathname === "/api/lan/status") && req.method === "POST") {
      // A JSON content type makes any other site's request preflight, which
      // this server never approves, so only CloudGrid's own page can drive the lights.
      if (!(req.headers.get("content-type") ?? "").includes("application/json")) return json({ error: "Expected application/json" }, 415);
      let body: { ip?: unknown; command?: unknown };
      try { body = (await req.json()) as typeof body; } catch { return json({ error: "Bad JSON" }, 400); }
      const ip = String(body.ip ?? "");
      if (!isPrivateIp(ip)) return json({ error: "ip must be a private LAN address" }, 400);
      if (url.pathname === "/api/lan/status") {
        const st = await status(ip);
        return st ? json({ status: st }) : json({ error: "No reply from " + ip }, 504);
      }
      if (!validCommand(body.command)) return json({ error: "command must be 1-64 base64 20-byte packets" }, 400);
      await sendPackets(ip, body.command);
      return json({ ok: true });
    }

    if (url.pathname === "/api/health") {
      return json({ ok: true });
    }

    // Static frontend. "/" serves the design-component page; everything else
    // maps to a file in web/. normalize() + the boundary check block path
    // traversal (e.g. /../server/ai.ts). The check requires the resolved path
    // to be WEB_DIR itself or a child under the separator — a bare startsWith
    // would also accept a sibling like ".../web-old".
    const rel = url.pathname === "/" ? "CloudGrid.dc.html" : url.pathname.slice(1);
    const path = normalize(join(WEB_DIR, rel));
    if (path === WEB_DIR || path.startsWith(WEB_DIR + sep)) {
      const file = Bun.file(path);
      if (await file.exists()) return new Response(file);
    }
    return json({ error: "Not found", path: url.pathname }, 404);
  },
});

console.log(`CloudGrid running on http://localhost:${server.port}` + (LAN ? " (Wi-Fi relay on)" : ""));
