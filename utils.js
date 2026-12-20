import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const HTML_ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

export function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch]);
}

// Derives an independent 32-byte key for one purpose from the master secret,
// so that a value signed for one purpose is never accepted for another.
export function deriveKey(secret, label) {
  return createHmac("sha256", secret).update(`copper-mcp:${label}`).digest();
}

export function safeEqual(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

// AES-256-GCM. Output: base64url(iv | tag | ciphertext).
export function encrypt(plaintext, key) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return b64url(Buffer.concat([iv, cipher.getAuthTag(), data]));
}

export function decrypt(encoded, key) {
  const raw = Buffer.from(encoded, "base64url");
  const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
}

export function jsonResult(data) {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

export function errorResult(msg) {
  return { content: [{ type: "text", text: JSON.stringify({ error: msg }, null, 2) }], isError: true };
}

export function b64url(buf) {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");
}

export function signJwt(payload, secret) {
  const hdr = b64url(Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const body = b64url(Buffer.from(JSON.stringify(payload)));
  const sig = b64url(createHmac("sha256", secret).update(`${hdr}.${body}`).digest());
  return `${hdr}.${body}.${sig}`;
}

export function verifyJwt(token, secret) {
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("Invalid JWT format");
  const [hdr, body, sig] = parts;
  const expected = b64url(createHmac("sha256", secret).update(`${hdr}.${body}`).digest());
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) throw new Error("Invalid JWT signature");
  return JSON.parse(Buffer.from(body, "base64url").toString());
}

export const STATUS_MAP = { Open: 0, Won: 1, Lost: 2, Abandoned: 3 };

export function toUnixTimestamp(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "number") return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (!isNaN(parsed)) return Math.floor(parsed / 1000);
  }
  return undefined;
}

export function toISODate(unixTs) {
  if (!unixTs) return null;
  const ts = typeof unixTs === "string" ? parseInt(unixTs, 10) : unixTs;
  if (!ts || isNaN(ts)) return null;
  const d = new Date(ts * 1000);
  if (isNaN(d.getTime()) || d.getFullYear() < 2000) return null;
  return d.toISOString().slice(0, 10);
}

export function parseStatusInput(statuses) {
  if (!statuses || !statuses.length) return undefined;
  return statuses.map((s) => {
    const n = Number(s);
    if (!isNaN(n)) return n;
    const mapped = STATUS_MAP[s];
    if (mapped === undefined) throw new Error(`Unknown status: "${s}". Valid: Open, Won, Lost, Abandoned`);
    return mapped;
  });
}

export function toCopperCloseDate(value) {
  if (value === undefined || value === null) return undefined;
  let d;
  if (typeof value === "number") {
    const ms = value < 10000000000 ? value * 1000 : value;
    d = new Date(ms);
  } else if (typeof value === "string") {
    if (/^\d{1,2}\/\d{1,2}\/\d{4}$/.test(value)) {
      return value;
    }
    const parsed = Date.parse(value);
    if (isNaN(parsed)) return undefined;
    d = new Date(parsed);
  }
  if (!d || isNaN(d.getTime())) return undefined;
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const yyyy = d.getFullYear();
  return `${mm}/${dd}/${yyyy}`;
}

export function parseCopperCloseDate(value) {
  if (!value) return null;
  if (typeof value === "string") {
    const match = value.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (match) {
      const [_, mm, dd, yyyy] = match;
      return `${yyyy}-${mm.padStart(2, "0")}-${dd.padStart(2, "0")}`;
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      return value;
    }
  }
  return toISODate(value);
}


