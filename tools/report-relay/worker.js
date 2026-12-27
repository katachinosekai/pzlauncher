import { validateRimCapture, MAX_CAPTURE } from "./rim-capture.js";

const MAX_TEXT = 4000;
const MAX_LOGS = 20 * 1024 * 1024;
const MAX_BODY = MAX_LOGS + 256 * 1024;
const PER_IP_PER_HOUR = 3;
const PER_DAY = 50;
const APPS = ["pzlauncher", "hidrelay"];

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
  return r.json();
}

const field = (form, name, max) => {
  const v = form.get(name);
  return typeof v === "string" ? v.slice(0, max) : "";
};

async function rimCapture(env, form, now, day) {
  if (form.get("logs")) return json(400, { error: "no attachments in a rim capture" });
  const text = form.get("payload");
  if (typeof text !== "string") return json(400, { error: "missing capture" });
  if (new TextEncoder().encode(text).length > MAX_CAPTURE) return json(413, { error: "capture too large" });
  const v = validateRimCapture(text);
  if (!v.ok) return json(400, { error: v.error });
  const c = v.capture;
  const id = now.toISOString().replace(/[-:.TZ]/g, "") + "-" + crypto.randomUUID().slice(0, 8);
  const path = "reports/hidrelay/rim-captures/" + day + "/" + id + ".json";
  const stored = JSON.stringify(c, null, 2) + "\n";
  await github(env, "PUT", "/contents/" + path, { message: "rim capture " + id, content: base64(new TextEncoder().encode(stored)) });
  const title = "[hidrelay] rim capture: " + c.rim.model;
  const body =
    "App: hidrelay  Version: `" + c.hidrelay_version + "`  OS: `" + c.os + "`" +
    "\n\nType: rim-capture  Rim model: " + c.rim.model + "  Rim code: " + c.rim.code +
    "\n\n### Note\n" + (c.note || "_(none)_") +
    "\n\nCapture: [`" + path + "`](../blob/HEAD/" + path + ")";
  await github(env, "POST", "/issues", { title, body, labels: ["app:hidrelay", "rim-capture"] });
  return json(200, { ok: true });
}

export default {
  async fetch(req, env) {
    if (req.method !== "POST") return json(405, { error: "POST only" });
    const len = parseInt(req.headers.get("content-length") || "0", 10);
    if (!len || len > MAX_BODY) return json(413, { error: "report too large" });

    const now = new Date();
    const day = now.toISOString().slice(0, 10);
    const hour = now.toISOString().slice(0, 13);
    const ip = await sha256hex((req.headers.get("cf-connecting-ip") || "?") + env.SALT);
    if (!(await bump(env.RL, "ip:" + ip.slice(0, 32) + ":" + hour, PER_IP_PER_HOUR, 7200))) {
      return json(429, { error: "too many reports from you this hour" });
    }
    if (!(await bump(env.RL, "day:" + day, PER_DAY, 172800))) {
      return json(429, { error: "daily report limit reached" });
    }

    let form;
    try {
      form = await req.formData();
    } catch {
      return json(400, { error: "bad form" });
    }
    const doing = field(form, "doing", MAX_TEXT).trim();
    const happened = field(form, "happened", MAX_TEXT).trim();
    const version = field(form, "version", 40);
    const os = field(form, "os", 40);
    const crash = form.get("crash") === "1";
    const app = field(form, "app", 40);
    if (!APPS.includes(app)) return json(400, { error: "unknown app" });
    if (field(form, "type", 40) === RIM_CAPTURE) {
      if (app !== "hidrelay") return json(400, { error: "unknown report type" });
      return rimCapture(env, form, now, day);
    }
    if (!doing && !happened) return json(400, { error: "empty report" });

    let logsPath = "";
    const logs = form.get("logs");
    if (logs && typeof logs !== "string") {
      if (logs.size > MAX_LOGS) return json(413, { error: "logs too large" });
      const bytes = new Uint8Array(await logs.arrayBuffer());
      if (bytes.length < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b || bytes[2] !== 3 || bytes[3] !== 4) {
        return json(400, { error: "logs must be a zip" });
      }
      const id = now.toISOString().replace(/[-:.TZ]/g, "") + "-" + crypto.randomUUID().slice(0, 8);
      logsPath = "reports/" + app + "/" + day + "/" + id + ".zip";
      await github(env, "PUT", "/contents/" + logsPath, { message: "report " + id, content: base64(bytes) });
    }

    const title = "[" + app + "] " + (crash ? "[crash] " : "") + (happened || doing).split("\n")[0].slice(0, 80);
    const body =
      "App: `" + app + "`  Version: `" + version + "`  OS: `" + os + "`" + (crash ? "  (offered after a crash)" : "") +
      "\n\n### What were you doing?\n" + (doing || "_(empty)_") +
      "\n\n### What happened?\n" + (happened || "_(empty)_") +
      "\n\n" + (logsPath ? "Logs: [`" + logsPath + "`](../blob/HEAD/" + logsPath + ")" : "No logs sent.");
    await github(env, "POST", "/issues", { title, body, labels: crash ? ["app:" + app, "crash"] : ["app:" + app] });
    return json(200, { ok: true });
  },
};
