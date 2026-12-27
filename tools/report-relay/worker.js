import { validateRimCapture, MAX_CAPTURE } from "./rim-capture.js";

const MAX_TEXT = 4000;
const MAX_LOGS = 5 * 1024 * 1024;
const MAX_BODY = MAX_LOGS + 256 * 1024;
const MAX_RIM_BODY = 64 * 1024;
const PER_IP_PER_HOUR = 3;
const DAILY = { pzlauncher: 50, hidrelay: 30 };
const APPS = Object.keys(DAILY);
const NO_LOGS_APPS = ["hidrelay"];
const CLIENT_HEADER = "x-report-client";
const HEADER_REQUIRED_APPS = ["hidrelay"];

const RIM_CAPTURE = "rim-capture";

const json = (status, obj) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });

async function sha256hex(s) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function base64(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

// Remove control, bidi and zero-width characters (newlines and tabs are kept unless oneLine).
const STRIP = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u00AD\u061C\u180E\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060-\u206F\uFEFF\uFFF9-\uFFFB]/g;
const ZWJ = "\u200d";
export function cleanText(s) {
  return String(s).replace(/\r\n?/g, "\n").replace(STRIP, "")
    .replace(/@/g, "@" + ZWJ) // no @user or @org/team mentions
    .replace(/#(?=\w)/g, "#" + ZWJ); // no #n or owner/repo#n references
}
// For text inside inline code: no backticks, no newlines.
export function cleanInline(s) {
  return cleanText(String(s).replace(/[\r\n\u2028\u2029]+/g, " ").replace(/`/g, "'"));
}
export function fenced(s) {
  const runs = s.match(/`+/g) || [];
  const n = Math.max(2, ...runs.map((r) => r.length)) + 1;
  const f = "`".repeat(n);
  return f + "\n" + s + "\n" + f;
}

// IPv6 is keyed per /64, IPv4 per address.
export function ipKey(ip) {
  ip = ip.trim().toLowerCase();
  const m4 = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (m4) return m4[1];
  if (!ip.includes(":")) return ip;
  let [head, tail] = ip.split("::");
  const h = head ? head.split(":") : [];
  const t = tail === undefined ? [] : tail ? tail.split(":") : [];
  const fill = tail === undefined ? 0 : Math.max(0, 8 - h.length - t.length);
  const groups = [...h, ...Array(fill).fill("0"), ...t].map((g) => g.padStart(4, "0"));
  return groups.slice(0, 4).join(":") + "::/64";
}

// Structural zip check: local header magic, end-of-central-directory record, sane sizes.
export function zipOk(b) {
  const u16 = (o) => b[o] | (b[o + 1] << 8);
  const u32 = (o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
  if (b.length < 22 || b[0] !== 0x50 || b[1] !== 0x4b || b[2] !== 3 || b[3] !== 4) return false;
  let e = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 22 - 65535); i--) {
    if (b[i] === 0x50 && b[i + 1] === 0x4b && b[i + 2] === 5 && b[i + 3] === 6) { e = i; break; }
  }
  if (e < 0) return false;
  const entries = u16(e + 10), cdSize = u32(e + 12), cdOff = u32(e + 16), comment = u16(e + 20);
  if (e + 22 + comment !== b.length) return false;
  if (entries < 1 || entries > 10000) return false;
  if (cdOff + cdSize !== e || cdSize < 46 * entries) return false;
  if (b[cdOff] !== 0x50 || b[cdOff + 1] !== 0x4b || b[cdOff + 2] !== 1 || b[cdOff + 3] !== 2) return false;
  return true;
}

async function bump(kv, key, limit, ttl) {
  const n = parseInt((await kv.get(key)) || "0", 10);
  if (n >= limit) return false;
  await kv.put(key, String(n + 1), { expirationTtl: ttl });
  return true;
}

async function github(env, method, path, body) {
  const r = await fetch("https://api.github.com/repos/" + env.REPO + path, {
    method,
    headers: {
      authorization: "Bearer " + env.GITHUB_TOKEN,
      accept: "application/vnd.github+json",
      "user-agent": "pzlauncher-report-relay",
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error("GitHub " + path + ": " + r.status);
  return r.json().catch(() => ({}));
}

// Store a file, then file the issue. If the issue fails, try to remove the file again and rethrow.
async function fileAndIssue(env, file, issue) {
  let sha;
  if (file) {
    const put = await github(env, "PUT", "/contents/" + file.path, { message: file.message, content: base64(file.bytes) });
    sha = put && put.content && put.content.sha;
  }
  try {
    await github(env, "POST", "/issues", issue);
  } catch (err) {
    if (file && sha) {
      try { await github(env, "DELETE", "/contents/" + file.path, { message: "remove orphan " + file.message, sha }); } catch {}
    }
    throw err;
  }
}

const field = (form, name, max) => {
  const v = form.get(name);
  return typeof v === "string" ? v.slice(0, max) : "";
};

async function rimCapture(env, form, now, day, charge) {
  if (form.get("logs")) return json(400, { error: "no attachments in a rim capture" });
  const text = form.get("payload");
  if (typeof text !== "string") return json(400, { error: "missing capture" });
  if (new TextEncoder().encode(text).length > MAX_CAPTURE) return json(413, { error: "capture too large" });
  const v = validateRimCapture(text);
  if (!v.ok) return json(400, { error: v.error });
  const c = v.capture;
  if (!(await charge())) return json(429, { error: "daily report limit reached" });
  const id = now.toISOString().replace(/[-:.TZ]/g, "") + "-" + crypto.randomUUID().slice(0, 8);
  const path = "reports/hidrelay/rim-captures/" + day + "/" + id + ".json";
  const stored = JSON.stringify(c, null, 2) + "\n";
  const title = "[hidrelay] rim capture: " + c.rim.model;
  const body =
    "App: hidrelay  Version: `" + cleanInline(c.hidrelay_version) + "`  OS: `" + cleanInline(c.os) + "`" +
    "\n\nType: rim-capture  Rim model: " + c.rim.model + "  Rim code: " + c.rim.code +
    "\n\n### Note\n" + (cleanText(c.note).trim() ? fenced(cleanText(c.note).trim()) : "_(none)_") +
    "\n\nCapture: [`" + path + "`](../blob/HEAD/" + path + ")";
  await fileAndIssue(env, { path, message: "rim capture " + id, bytes: new TextEncoder().encode(stored) }, { title, body, labels: ["app:hidrelay", "rim-capture"] });
  return json(200, { ok: true });
}

export default {
  async fetch(req, env) {
    try {
      return await handle(req, env);
    } catch {
      return json(502, { error: "report relay upstream error" });
    }
  },
};

async function handle(req, env) {
    if (req.method !== "POST") return json(405, { error: "POST only" });
    if (!env.SALT || !env.GITHUB_TOKEN) return json(500, { error: "relay not configured" });
    const len = parseInt(req.headers.get("content-length") || "0", 10);
    if (!len || len > MAX_BODY) return json(413, { error: "report too large" });
    const client = (req.headers.get(CLIENT_HEADER) || "").trim();
    // hidrelay never uploads logs, so everything it sends is small.
    if (client === "hidrelay" && len > MAX_RIM_BODY) return json(413, { error: "report too large" });

    const now = new Date();
    const day = now.toISOString().slice(0, 10);
    const hour = now.toISOString().slice(0, 13);
    const ip = await sha256hex(ipKey(req.headers.get("cf-connecting-ip") || "?") + env.SALT);
    if (!(await bump(env.RL, "ip:" + ip.slice(0, 32) + ":" + hour, PER_IP_PER_HOUR, 7200))) {
      return json(429, { error: "too many reports from you this hour" });
    }

    let form;
    try {
      form = await req.formData();
    } catch {
      return json(400, { error: "bad form" });
    }
    const app = field(form, "app", 40);
    if (!APPS.includes(app)) return json(400, { error: "unknown app" });
    if (client && client !== app) return json(400, { error: "client does not match app" });
    if (HEADER_REQUIRED_APPS.includes(app) && client !== app) return json(403, { error: "missing client header" });
    // Charged only once the report has passed validation.
    const charge = () => bump(env.RL, "day:" + app + ":" + day, DAILY[app], 172800);
    const isRim = field(form, "type", 40) === RIM_CAPTURE;
    if (isRim) {
      if (app !== "hidrelay") return json(400, { error: "unknown report type" });
      if (len > MAX_RIM_BODY) return json(413, { error: "report too large" });
      return rimCapture(env, form, now, day, charge);
    }
    const doing = cleanText(field(form, "doing", MAX_TEXT)).trim();
    const happened = cleanText(field(form, "happened", MAX_TEXT)).trim();
    const version = cleanInline(field(form, "version", 40));
    const os = cleanInline(field(form, "os", 40));
    const crash = form.get("crash") === "1";
    if (!doing && !happened) return json(400, { error: "empty report" });

    let logsPath = "";
    let file = null;
    const logs = form.get("logs");
    if (logs && typeof logs !== "string") {
      if (NO_LOGS_APPS.includes(app)) return json(400, { error: "no attachments for this app" });
      if (logs.size > MAX_LOGS) return json(413, { error: "logs too large" });
      const bytes = new Uint8Array(await logs.arrayBuffer());
      if (!zipOk(bytes)) return json(400, { error: "logs must be a zip" });
      const id = now.toISOString().replace(/[-:.TZ]/g, "") + "-" + crypto.randomUUID().slice(0, 8);
      logsPath = "reports/" + app + "/" + day + "/" + id + ".zip";
      file = { path: logsPath, message: "report " + id, bytes };
    }
    if (!(await charge())) return json(429, { error: "daily report limit reached" });

    const title = "[" + app + "] " + (crash ? "[crash] " : "") + (happened || doing).split("\n")[0].slice(0, 80);
    const body =
      "App: `" + app + "`  Version: `" + version + "`  OS: `" + os + "`" + (crash ? "  (offered after a crash)" : "") +
      "\n\n### What were you doing?\n" + (doing || "_(empty)_") +
      "\n\n### What happened?\n" + (happened || "_(empty)_") +
      "\n\n" + (logsPath ? "Logs: [`" + logsPath + "`](../blob/HEAD/" + logsPath + ")" : "No logs sent.");
    await fileAndIssue(env, file, { title, body, labels: crash ? ["app:" + app, "crash"] : ["app:" + app] });
    return json(200, { ok: true });
}
