import crypto from "node:crypto";
import { fetch } from "@forge/api";

export interface BridgeConfig {
  relayUrl: string;
  bridgeSecret: string;
}

export function getBridgeConfig(): BridgeConfig {
  const relayUrl = (process.env.ADESK_RELAY_URL ?? "").trim().replace(/\/+$/, "");
  const bridgeSecret = (process.env.ADESK_BRIDGE_SECRET ?? "").trim();

  if (!relayUrl || !bridgeSecret) {
    throw new Error("ADESK_RELAY_URL and ADESK_BRIDGE_SECRET must be configured in Forge variables.");
  }
  return { relayUrl, bridgeSecret };
}

export async function callRelayApi<T = unknown>(params: {
  method: "GET" | "POST" | "DELETE";
  path: string;
  siteId: string;
  actor: string;
  body?: unknown;
}): Promise<{ ok: boolean; status: number; data?: T; error?: { code: string; message: string } }> {
  const { relayUrl, bridgeSecret } = getBridgeConfig();
  const rawBody = params.method === "GET" || params.body === undefined ? "" : JSON.stringify(params.body);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = crypto.randomBytes(16).toString("hex");
  const urlObj = new URL(`${relayUrl}${params.path}`);
  const bodyHash = crypto.createHash("sha256").update(rawBody, "utf8").digest("hex");
  const canonical = `${params.method}\n${urlObj.pathname}\n${timestamp}\n${nonce}\n${params.siteId}\n${params.actor}\n${bodyHash}`;
  const signature = crypto
    .createHmac("sha256", bridgeSecret)
    .update(canonical, "utf8")
    .digest("hex");

  const response = await fetch(urlObj.toString(), {
    method: params.method,
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      "x-adesk-timestamp": timestamp,
      "x-adesk-nonce": nonce,
      "x-adesk-signature": signature,
      "x-adesk-site-id": params.siteId,
      "x-adesk-actor": params.actor,
    },
    body: params.method === "GET" ? undefined : rawBody,
  });

  const text = await response.text();
  try {
    const parsed = JSON.parse(text) as {
      ok?: boolean;
      data?: T;
      error?: { code: string; message: string };
    };
    return {
      ok: Boolean(parsed.ok ?? response.ok),
      status: response.status,
      data: parsed.data ?? (response.ok ? (parsed as unknown as T) : undefined),
      error: parsed.error,
    };
  } catch {
    return {
      ok: false,
      status: response.status,
      error: {
        code: "RELAY_PARSE_ERROR",
        message: text.slice(0, 300) || `Relay returned HTTP ${response.status}.`,
      },
    };
  }
}
