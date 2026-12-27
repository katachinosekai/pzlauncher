// Run: node --test tools/report-relay/   (no network, no Cloudflare: KV and GitHub are mocked)
import test from "node:test";
import assert from "node:assert/strict";
import worker from "./worker.js";

const profile = "90" + "ab".repeat(240);
const good = () => ({
  schema: "hidrelay-rim-capture/1",
  hidrelay_version: "1.4.0",
  os: "Fedora Linux 44",
  base: { model: "GT DD Pro", usb_revision: "1.2", firmware_number: 321 },
  rim: { model: "GT Neo", code: 5, detection_rule: "code 5 and byte 233" },
  report_90: profile,
  idle_input_01: "01" + "00".repeat(10),
  decoded: { brightness: 3, mode: "static", colors: [1, 2, 3], flag: true },
  note: "Works fine",
});

function env() {
  const kv = new Map();
  return {
    REPO: "o/r", GITHUB_TOKEN: "t", SALT: "s",
    RL: { get: async (k) => kv.get(k) ?? null, put: async (k, v) => void kv.set(k, v) },
  };
}

async function call(fields, e = env()) {
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url, method: init.method, body: JSON.parse(init.body) });
    return new Response("{}", { status: 200 });
  };
  try {
    const fd = new FormData();
    for (const [k, v] of Object.entries(fields)) fd.append(k, v);
    const raw = new Request("https://x/", { method: "POST", body: fd });
    const buf = await raw.arrayBuffer();
    const req = new Request("https://x/", { method: "POST", headers: { "content-type": raw.headers.get("content-type"), "content-length": String(buf.byteLength) }, body: buf });
    const res = await worker.fetch(req, e);
    return { status: res.status, body: await res.json(), calls };
  } finally {
    globalThis.fetch = realFetch;
  }
}
const rim = (c, extra = {}) => call({ app: "hidrelay", type: "rim-capture", payload: typeof c === "string" ? c : JSON.stringify(c), ...extra });

test("valid capture is stored and filed", async () => {
  const r = await rim(good());
  assert.equal(r.status, 200);
  assert.equal(r.calls.length, 2);
  const [put, issue] = r.calls;
  assert.equal(put.method, "PUT");
  assert.match(put.url, /\/contents\/reports\/hidrelay\/rim-captures\/\d{4}-\d\d-\d\d\/\d{14,}-[0-9a-f]{8}\.json$/);
  assert.deepEqual(JSON.parse(Buffer.from(put.body.content, "base64").toString()), good());
  assert.equal(issue.method, "POST");
  assert.ok(issue.url.endsWith("/issues"));
  assert.equal(issue.body.title, "[hidrelay] rim capture: GT Neo");
  assert.deepEqual(issue.body.labels, ["app:hidrelay", "rim-capture"]);
  assert.ok(issue.body.body.startsWith("App: hidrelay"));
});

test("every rim model in the list is accepted", async () => {
  for (const m of ["GTS", "FX", "FX Pro", "GTC", "GT Neo", "Neo X", "GT1", "GT4", "unknown"]) {
    const c = good(); c.rim.model = m;
    assert.equal((await rim(c)).status, 200, m);
  }
});

const mutate = (fn) => { const c = good(); fn(c); return c; };
const invalid = {
  "not json": "{nope",
  "extra top key": mutate((c) => { c.extra = 1; }),
  "missing key": mutate((c) => { delete c.note; }),
  "extra nested key": mutate((c) => { c.rim.serial_x = 1; }),
  "wrong schema": mutate((c) => { c.schema = "hidrelay-rim-capture/2"; }),
  "report too short": mutate((c) => { c.report_90 = profile.slice(0, -2); }),
  "report too long": mutate((c) => { c.report_90 += "00"; }),
  "report non-hex": mutate((c) => { c.report_90 = "90" + "zz".repeat(240); }),
  "report uppercase hex": mutate((c) => { c.report_90 = profile.toUpperCase(); }),
  "report wrong id": mutate((c) => { c.report_90 = "91" + "ab".repeat(240); }),
  "unknown rim model": mutate((c) => { c.rim.model = "GT9"; }),
  "rim model case": mutate((c) => { c.rim.model = "gts"; }),
  "note too long": mutate((c) => { c.note = "a".repeat(501); }),
  "note with serial": mutate((c) => { c.note = "serial: ABC123XYZ"; }),
  "note with long token": mutate((c) => { c.note = "SN1234567890"; }),
  "note with path": mutate((c) => { c.note = "saved in /home/bob/x.json"; }),
  "note with windows path": mutate((c) => { c.note = "C:\\Users\\bob"; }),
  "note with email": mutate((c) => { c.note = "me at bob@example.com"; }),
  "note with hostname": mutate((c) => { c.note = "pc.lan"; }),
  "note with IPv4": mutate((c) => { c.note = "from 192.168.1.20"; }),
  "note with IPv6": mutate((c) => { c.note = "fe80::1ff:fe23:4567:890a"; }),
  "decoded with path": mutate((c) => { c.decoded.x = "/home/bob"; }),
  "decoded too deep": mutate((c) => { c.decoded = { a: { b: { c: { d: { e: 1 } } } } }; }),
  "bad firmware": mutate((c) => { c.base.firmware_number = "321"; }),
  "oversized": mutate((c) => { c.decoded = Object.fromEntries(Array.from({ length: 80 }, (_, i) => ["k" + i, "x".repeat(60)])); c.note = "n".repeat(500); c.pad = "p".repeat(16384); }),
};
for (const [name, c] of Object.entries(invalid)) {
  test("rejects: " + name, async () => {
    const r = await rim(c);
    assert.ok(r.status === 400 || r.status === 413, name + " -> " + r.status);
    assert.equal(r.calls.length, 0);
  });
}

test("rejects rim-capture for another app, missing payload, and attachments", async () => {
  assert.equal((await call({ app: "pzlauncher", type: "rim-capture", payload: JSON.stringify(good()) })).status, 400);
  assert.equal((await call({ app: "hidrelay", type: "rim-capture" })).status, 400);
  assert.equal((await rim(good(), { logs: new Blob(["PK\x03\x04zzzz"]) })).status, 400);
});

test("rim-capture shares the rate limits", async () => {
  const e = env();
  for (let i = 0; i < 3; i++) assert.equal((await call({ app: "hidrelay", type: "rim-capture", payload: JSON.stringify(good()) }, e)).status, 200);
  assert.equal((await call({ app: "hidrelay", type: "rim-capture", payload: JSON.stringify(good()) }, e)).status, 429);
});

test("pzlauncher report path is unchanged", async () => {
  const r = await call({ app: "pzlauncher", doing: "playing", happened: "it broke", version: "1.2", os: "Linux", crash: "1" });
  assert.equal(r.status, 200);
  assert.equal(r.calls.length, 1);
  assert.equal(r.calls[0].body.title, "[pzlauncher] [crash] it broke");
  assert.deepEqual(r.calls[0].body.labels, ["app:pzlauncher", "crash"]);
  assert.equal(r.calls[0].body.body,
    "App: `pzlauncher`  Version: `1.2`  OS: `Linux`  (offered after a crash)\n\n### What were you doing?\nplaying\n\n### What happened?\nit broke\n\nNo logs sent.");
  const r2 = await call({ app: "pzlauncher", doing: "x", happened: "y" });
  assert.deepEqual(r2.calls[0].body.labels, ["app:pzlauncher"]);
  assert.equal((await call({ app: "nope", doing: "x" })).status, 400);
  assert.equal((await call({ app: "pzlauncher" })).status, 400);
});

test("hidrelay crash report without a type still works", async () => {
  const r = await call({ app: "hidrelay", happened: "boom", crash: "1" });
  assert.equal(r.status, 200);
  assert.deepEqual(r.calls[0].body.labels, ["app:hidrelay", "crash"]);
});
