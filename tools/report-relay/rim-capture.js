// Strict validation for type=rim-capture reports (schema hidrelay-rim-capture/1).
// Pure functions, no I/O. Everything that is not on the allow-list is rejected.

export const SCHEMA = "hidrelay-rim-capture/1";
export const MAX_CAPTURE = 16 * 1024;
export const MAX_NOTE = 500;
export const RIM_MODELS = ["GTS", "FX", "FX Pro", "GTC", "GT Neo", "Neo X", "GT1", "GT4", "unknown"];

const TOP_KEYS = ["schema", "hidrelay_version", "os", "base", "rim", "report_90", "idle_input_01", "decoded", "note"];
const BASE_KEYS = ["model", "usb_revision", "firmware_number"];
const RIM_KEYS = ["model", "code", "detection_rule"];

const SAFE_LABEL = /^[A-Za-z0-9 .,_()+/-]{0,64}$/;
const PROFILE_HEX = /^90[0-9a-f]{480}$/; // 241 bytes, report ID 0x90
const INPUT_HEX = /^01(?:[0-9a-f]{2}){0,63}$/; // input report 0x01, at most 64 bytes

// Things that look personal. Applied to every string except the two report hex fields.
const PERSONAL = [
  ["an email address", /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/],
  ["a file path", /(?:~|[A-Za-z]:\\|\\\\|\/(?:home|Users|root|run|media|mnt|dev|sys|proc|tmp|var|etc|usr|opt)\b)[^\s"',;]*/],
  ["a USB path", /\b\d{1,3}-\d{1,3}(?:\.\d{1,3})+(?::\d+(?:\.\d+)*)?\b|\b\d{1,3}-\d{1,3}:\d+\.\d+\b/],
  ["an IPv4 address", /(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?![\w.]*\w)/],
  ["an IPv6 address", /(?<![\w:])(?:[0-9A-Fa-f]{0,4}:){2,7}[0-9A-Fa-f]{0,4}(?![\w:])/],
  ["a serial or host label", /\b(?:serial(?:\s*(?:no|number|#))?|s\/?n|uniq|iserial|hostname|host|user(?:name)?)\s*[:=#]?\s*\S+/i],
  ["a hostname", /\b[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.(?:local|lan|home|internal|localdomain|com|net|org|io|dev|app)\b/i],
  ["a serial-like token", /\b(?=[A-Za-z0-9-]*\d)(?=[A-Za-z0-9-]*[A-Za-z])[A-Za-z0-9-]{9,}\b/],
  ["a long hex string", /\b[0-9A-Fa-f]{12,}\b/],
];

export function findPersonal(text) {
  return PERSONAL.filter(([, re]) => re.test(text)).map(([name]) => name);
}

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const sameKeys = (o, keys) => {
  const k = Object.keys(o);
  return k.length === keys.length && keys.every((x) => Object.hasOwn(o, x));
};
const label = (v) => typeof v === "string" && SAFE_LABEL.test(v);
const int = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;

function checkDecoded(v, depth) {
  if (depth > 3) return false;
  if (v === null || typeof v === "boolean") return true;
  if (typeof v === "number") return Number.isFinite(v) && Math.abs(v) < 1e12;
  if (typeof v === "string") return label(v);
  if (Array.isArray(v)) return v.length <= 80 && v.every((x) => checkDecoded(x, depth + 1));
  if (isObj(v)) {
    const k = Object.keys(v);
    return k.length <= 80 && k.every((key) => label(key) && checkDecoded(v[key], depth + 1));
  }
  return false;
}

// Returns { ok: true, capture } or { ok: false, error }.
export function validateRimCapture(text) {
  const bad = (error) => ({ ok: false, error });
  if (typeof text !== "string" || !text) return bad("missing capture");
  if (new TextEncoder().encode(text).length > MAX_CAPTURE) return bad("capture too large");
  let c;
  try {
    c = JSON.parse(text);
  } catch {
    return bad("capture is not JSON");
  }
  if (!isObj(c) || !sameKeys(c, TOP_KEYS)) return bad("unexpected capture keys");
  if (c.schema !== SCHEMA) return bad("unknown capture schema");
  if (!label(c.hidrelay_version) || !label(c.os)) return bad("bad version or os");
  if (!isObj(c.base) || !sameKeys(c.base, BASE_KEYS)) return bad("unexpected base keys");
  if (!label(c.base.model) || !label(c.base.usb_revision) || !int(c.base.firmware_number, 0, 65535)) {
    return bad("bad base fields");
  }
  if (!isObj(c.rim) || !sameKeys(c.rim, RIM_KEYS)) return bad("unexpected rim keys");
  if (!RIM_MODELS.includes(c.rim.model)) return bad("unknown rim model");
  if (!int(c.rim.code, 0, 15) || !label(c.rim.detection_rule)) return bad("bad rim fields");
  if (typeof c.report_90 !== "string" || !PROFILE_HEX.test(c.report_90)) return bad("report_90 must be 482 lowercase hex characters of report 0x90");
  if (typeof c.idle_input_01 !== "string" || !INPUT_HEX.test(c.idle_input_01)) return bad("bad idle_input_01");
  if (!isObj(c.decoded) || !checkDecoded(c.decoded, 0)) return bad("bad decoded fields");
  if (typeof c.note !== "string" || c.note.length > MAX_NOTE) return bad("note must be at most 500 characters");
  const { report_90, idle_input_01, ...rest } = c;
  const found = findPersonal(JSON.stringify(rest));
  if (found.length) return bad("capture looks like it contains " + found.join(", "));
  return { ok: true, capture: c };
}
