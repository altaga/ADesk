const encoder = new TextEncoder();

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(input));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function timingSafeEqual(a: string, b: string): boolean {
  const bytesA = encoder.encode(a);
  const bytesB = encoder.encode(b);
  const maxLen = Math.max(bytesA.length, bytesB.length);
  let diff = bytesA.length ^ bytesB.length;
  for (let i = 0; i < maxLen; i += 1) {
    const x = i < bytesA.length ? bytesA[i] : 0;
    const y = i < bytesB.length ? bytesB[i] : 0;
    diff |= x ^ y;
  }
  return diff === 0;
}

export function randomTokenHex(byteLength = 32): string {
  const buf = new Uint8Array(byteLength);
  crypto.getRandomValues(buf);
  return Array.from(buf)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export interface BridgeIdentity {
  siteId: string;
  actor: string;
}

const MAX_CLOCK_SKEW_SECONDS = 300;

export async function verifyBridgeHmac(
  request: Request,
  rawBody: string,
  secret: string,
  db: D1Database,
): Promise<{ ok: true; identity: BridgeIdentity } | { ok: false; code: string; message: string; status: number }> {
  if (!secret || secret.trim().length < 16) {
    return {
      ok: false,
      code: "BRIDGE_SECRET_UNCONFIGURED",
      message: "Bridge authentication is not configured.",
      status: 503,
    };
  }

  const timestampRaw = request.headers.get("x-adesk-timestamp")?.trim() ?? "";
  const nonce = request.headers.get("x-adesk-nonce")?.trim() ?? "";
  const signature = request.headers.get("x-adesk-signature")?.trim().toLowerCase() ?? "";
  const siteId = request.headers.get("x-adesk-site-id")?.trim() ?? "";
  const actor = request.headers.get("x-adesk-actor")?.trim() ?? "";

  if (!timestampRaw || !nonce || !signature || !siteId || !actor) {
    return {
      ok: false,
      code: "UNAUTHORIZED",
      message: "Missing required bridge authentication headers.",
      status: 401,
    };
  }

  if (!/^[A-Za-z0-9._:-]{4,128}$/.test(siteId) || !/^[A-Za-z0-9._:@-]{2,128}$/.test(actor)) {
    return {
      ok: false,
      code: "UNAUTHORIZED",
      message: "Invalid bridge caller identity format.",
      status: 401,
    };
  }

  if (!/^[A-Za-z0-9_-]{12,128}$/.test(nonce) || !/^[0-9a-f]{64}$/.test(signature)) {
    return {
      ok: false,
      code: "UNAUTHORIZED",
      message: "Invalid nonce or signature encoding.",
      status: 401,
    };
  }

  const ts = Number(timestampRaw);
  const nowSec = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > MAX_CLOCK_SKEW_SECONDS) {
    return {
      ok: false,
      code: "UNAUTHORIZED",
      message: "Request timestamp is outside the allowed window.",
      status: 401,
    };
  }

  const url = new URL(request.url);
  const bodyHash = await sha256Hex(rawBody);
  const canonical = `${request.method.toUpperCase()}\n${url.pathname}\n${timestampRaw}\n${nonce}\n${siteId}\n${actor}\n${bodyHash}`;

  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sigBuf = await crypto.subtle.sign("HMAC", key, encoder.encode(canonical));
  const expected = Array.from(new Uint8Array(sigBuf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

  if (!timingSafeEqual(signature, expected)) {
    return {
      ok: false,
      code: "UNAUTHORIZED",
      message: "Bridge signature verification failed.",
      status: 401,
    };
  }

  const nonceKey = `${siteId}:${nonce}`;
  const expiresAt = nowSec + MAX_CLOCK_SKEW_SECONDS * 2;
  try {
    await db.prepare("DELETE FROM used_nonces WHERE expires_at < ?").bind(nowSec).run();
    const insertRes = await db
      .prepare("INSERT OR IGNORE INTO used_nonces (nonce_key, expires_at) VALUES (?, ?)")
      .bind(nonceKey, expiresAt)
      .run();
    if (!insertRes.meta.changes || insertRes.meta.changes < 1) {
      return {
        ok: false,
        code: "UNAUTHORIZED",
        message: "Replay nonce rejected.",
        status: 401,
      };
    }
  } catch {
    return {
      ok: false,
      code: "AUTH_BACKEND_ERROR",
      message: "Unable to verify request nonce.",
      status: 503,
    };
  }

  return { ok: true, identity: { siteId, actor } };
}
