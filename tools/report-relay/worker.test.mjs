// Run: node --test tools/report-relay/   (no network, no Cloudflare: KV and GitHub are mocked)
import test from "node:test";
import assert from "node:assert/strict";
import worker, { cleanText, fenced, ipKey, zipOk } from "./worker.js";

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

async function call(fields, e = env(), opts = {}) {
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url, method: init.method, body: JSON.parse(init.body) });
    if (opts.fail && opts.fail(init.method, url)) return new Response("{}", { status: 422 });
    return new Response(JSON.stringify({ content: { sha: "abc123" } }), { status: 200 });
  };
  try {
    const fd = new FormData();
    for (const [k, v] of Object.entries(fields)) fd.append(k, v);
    const raw = new Request("https://x/", { method: "POST", body: fd });
    const buf = await raw.arrayBuffer();
    const headers = { "content-type": raw.headers.get("content-type"), "content-length": String(opts.length ?? buf.byteLength) };
    if (fields.app === "hidrelay" && !opts.noHeader) headers["x-report-client"] = "hidrelay";
    if (opts.ip) headers["cf-connecting-ip"] = opts.ip;
    Object.assign(headers, opts.headers);
    const req = new Request("https://x/", { method: "POST", headers, body: buf });
    const res = await worker.fetch(req, e);
    return { status: res.status, body: await res.json(), calls, buf };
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

// ---- hardening ----

const zip = (extra = {}) => {
  const cd = Buffer.alloc(46); cd.writeUInt32LE(0x02014b50, 0);
  const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0);
  const eocd = Buffer.alloc(22); eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(extra.entries ?? 1, 10); eocd.writeUInt32LE(extra.cdSize ?? 46, 12); eocd.writeUInt32LE(extra.cdOff ?? 30, 16);
  return Buffer.concat([lh, cd, eocd, extra.tail ?? Buffer.alloc(0)]);
};
const withLogs = (b) => ({ app: "pzlauncher", happened: "x", logs: new Blob([b]) });

test("mentions and references in the rim note are neutralised and fenced", async () => {
  const c = good(); c.note = "ping @octocat and @org/team see #12 o/r#5\u202e\u200b ```x``` \u0007";
  const r = await rim(c);
  assert.equal(r.status, 200);
  const b = r.calls[1].body.body;
  assert.ok(!/@(?!\u200d)/.test(b) && !/#(?=\d)/.test(b));
  assert.ok(!/[\u202e\u200b\u0007]/.test(b));
  assert.match(b, /### Note\n````\nping @\u200doctocat[^]*\n````\n\nCapture:/);
});

test("fence is longer than any backtick run", () => {
  assert.equal(fenced("a ````` b"), "``````\na ````` b\n``````");
  assert.equal(fenced("a"), "```\na\n```");
});

test("empty note renders as none", async () => {
  const c = good(); c.note = "";
  assert.match((await rim(c)).calls[1].body.body, /### Note\n_\(none\)_/);
});

test("legacy free text is cleaned, version and os stay in safe inline code", async () => {
  const r = await call({ app: "pzlauncher", doing: "hi @bob #3\u202e", happened: "x\u200by", version: "1`\n@a", os: "L`inux\nX" });
  assert.equal(r.status, 200);
  const b = r.calls[0].body.body;
  assert.ok(b.includes("Version: `1' @\u200da`  OS: `L'inux X`"));
  assert.ok(b.includes("hi @\u200dbob #\u200d3\n"));
  assert.ok(!/[\u202e\u200b]/.test(b));
  assert.ok(cleanText("a\u0000b\u2066c") === "abc");
});

test("hidrelay cannot upload logs", async () => {
  const r = await call({ app: "hidrelay", happened: "x", logs: new Blob([zip()]) });
  assert.equal(r.status, 400);
  assert.equal(r.calls.length, 0);
});

test("zip structure is checked", async () => {
  assert.equal((await call(withLogs(zip()))).status, 200);
  assert.equal((await call(withLogs(Buffer.concat([Buffer.from("PK\x03\x04"), Buffer.alloc(100)])))).status, 400);
  assert.equal((await call(withLogs(zip({ entries: 0 })))).status, 400);
  assert.equal((await call(withLogs(zip({ cdOff: 5000 })))).status, 400);
  assert.equal((await call(withLogs(zip({ cdSize: 400 })))).status, 400);
  assert.equal((await call(withLogs(zip({ tail: Buffer.from("junk") })))).status, 400);
  assert.equal(zipOk(new Uint8Array(3)), false);
});

test("logs over 5 MiB are refused", async () => {
  const big = Buffer.concat([zip(), Buffer.alloc(5 * 1024 * 1024)]);
  assert.equal((await call(withLogs(big))).status, 413);
});

test("invalid reports do not consume the daily budget", async () => {
  const e = env();
  for (let i = 0; i < 60; i++) {
    const r = await call({ app: "nope" }, e, { ip: "10.0.0." + i });
    assert.equal(r.status, 400);
  }
  assert.equal((await call({ app: "pzlauncher", happened: "ok" }, e, { ip: "10.1.1.1" })).status, 200);
});

test("per-app daily budgets are separate", async () => {
  const e = env();
  for (let i = 0; i < 30; i++) assert.equal((await call({ app: "hidrelay", happened: "x" }, e, { ip: "10.0.1." + i })).status, 200);
  assert.equal((await call({ app: "hidrelay", happened: "x" }, e, { ip: "10.0.2.1" })).status, 429);
  assert.equal((await call({ app: "pzlauncher", happened: "x" }, e, { ip: "10.0.2.2" })).status, 200);
  for (let i = 0; i < 49; i++) assert.equal((await call({ app: "pzlauncher", happened: "x" }, e, { ip: "10.0.3." + i })).status, 200);
  assert.equal((await call({ app: "pzlauncher", happened: "x" }, e, { ip: "10.0.4.1" })).status, 429);
});

test("IPv6 is keyed per /64, per-IP hourly limit kept", async () => {
  assert.equal(ipKey("2001:db8:1:2:aaaa::1"), ipKey("2001:DB8:1:2:0:0:0:ffff"));
  assert.notEqual(ipKey("2001:db8:1:2::1"), ipKey("2001:db8:1:3::1"));
  assert.equal(ipKey("::ffff:1.2.3.4"), "1.2.3.4");
  const e = env();
  for (let i = 0; i < 3; i++) assert.equal((await call({ app: "pzlauncher", happened: "x" }, e, { ip: "2001:db8:1:2::" + (i + 1) })).status, 200);
  assert.equal((await call({ app: "pzlauncher", happened: "x" }, e, { ip: "2001:db8:1:2:9::9" })).status, 429);
  assert.equal((await call({ app: "pzlauncher", happened: "x" }, e, { ip: "2001:db8:1:3::1" })).status, 200);
});

test("hidrelay requires the X-Report-Client header, pzlauncher does not", async () => {
  assert.equal((await call({ app: "hidrelay", happened: "x" }, env(), { noHeader: true })).status, 403);
  assert.equal((await call({ app: "hidrelay", type: "rim-capture", payload: JSON.stringify(good()) }, env(), { noHeader: true })).status, 403);
  assert.equal((await call({ app: "hidrelay", happened: "x" }, env(), { noHeader: true, headers: { "x-report-client": "pzlauncher" } })).status, 400);
  assert.equal((await call({ app: "pzlauncher", happened: "x" })).status, 200);
  assert.equal((await call({ app: "pzlauncher", happened: "x" }, env(), { headers: { "x-report-client": "pzlauncher" } })).status, 200);
  assert.equal((await call({ app: "pzlauncher", happened: "x" }, env(), { headers: { "x-report-client": "hidrelay" } })).status, 400);
});

test("fails closed without SALT or GITHUB_TOKEN", async () => {
  for (const k of ["SALT", "GITHUB_TOKEN"]) {
    const e = env(); delete e[k];
    const r = await call({ app: "pzlauncher", happened: "x" }, e);
    assert.equal(r.status, 500);
    assert.deepEqual(r.body, { error: "relay not configured" });
    assert.equal(r.calls.length, 0);
  }
});

test("issue failure after file PUT deletes the file and returns a static 502", async () => {
  const r = await call(withLogs(zip()), env(), { fail: (m, u) => m === "POST" });
  assert.equal(r.status, 502);
  assert.deepEqual(r.body, { error: "report relay upstream error" });
  assert.deepEqual(r.calls.map((c) => c.method), ["PUT", "POST", "DELETE"]);
  assert.equal(r.calls[2].body.sha, "abc123");
  assert.equal(r.calls[2].url, r.calls[0].url);
  const r2 = await rim(good());
  assert.equal(r2.status, 200);
  const r3 = await call({ app: "hidrelay", type: "rim-capture", payload: JSON.stringify(good()) }, env(), { fail: (m) => m === "POST" });
  assert.equal(r3.status, 502);
  assert.deepEqual(r3.calls.map((c) => c.method), ["PUT", "POST", "DELETE"]);
});

test("failed PUT or failed DELETE still gives a static 502", async () => {
  assert.equal((await call(withLogs(zip()), env(), { fail: (m) => m === "PUT" })).status, 502);
  const r = await call(withLogs(zip()), env(), { fail: (m) => m !== "PUT" });
  assert.equal(r.status, 502);
  assert.equal((await call({ app: "pzlauncher", happened: "x" }, env(), { fail: () => true })).status, 502);
});

test("rim-capture requests over 64 KiB are rejected before parsing", async () => {
  const r = await call({ app: "hidrelay", type: "rim-capture", payload: "x" }, env(), { length: 64 * 1024 + 1 });
  assert.equal(r.status, 413);
  assert.equal(r.calls.length, 0);
  // without the header the type is only known after parsing; still capped
  const r2 = await call({ app: "pzlauncher", type: "rim-capture", payload: "x" }, env(), { length: 64 * 1024 + 1 });
  assert.equal(r2.status, 400);
});
