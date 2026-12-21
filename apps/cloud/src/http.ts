export function getRequestId(request: Request): string {
  const existing = request.headers.get("x-request-id")?.trim();
  if (existing && /^[A-Za-z0-9._:-]{8,64}$/.test(existing)) {
    return existing;
  }
  return crypto.randomUUID();
}

export function resolveAllowedOrigin(request: Request, allowedOriginsRaw?: string): string | null {
  const origin = request.headers.get("origin");
  if (!origin || !allowedOriginsRaw) {
    return null;
  }
  const allowlist = allowedOriginsRaw
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0 && item !== "*");
  return allowlist.includes(origin) ? origin : null;
}

export function withSecurityHeaders(
  response: Response,
  request: Request,
  allowedOriginsRaw?: string,
): Response {
  const headers = new Headers(response.headers);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Cache-Control", "no-store");
  headers.set("Vary", "Origin");

  const allowedOrigin = resolveAllowedOrigin(request, allowedOriginsRaw);
  if (allowedOrigin) {
    headers.set("Access-Control-Allow-Origin", allowedOrigin);
    headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    headers.set(
      "Access-Control-Allow-Headers",
      "Content-Type, X-ADesk-Timestamp, X-ADesk-Nonce, X-ADesk-Signature, X-ADesk-Site-Id, X-ADesk-Actor, X-Request-Id",
    );
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function jsonOk<T>(data: T, requestId: string, status = 200): Response {
  return new Response(
    JSON.stringify({
      ok: true,
      data,
      meta: { request_id: requestId },
    }),
    {
      status,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "x-request-id": requestId,
      },
    },
  );
}

export function jsonError(
  code: string,
  message: string,
  requestId: string,
  status: number,
  options?: { field?: string | null; retryable?: boolean },
): Response {
  return new Response(
    JSON.stringify({
      ok: false,
      error: {
        code,
        message,
        field: options?.field ?? null,
        retryable: options?.retryable ?? status >= 500,
      },
      meta: { request_id: requestId },
    }),
    {
      status,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "x-request-id": requestId,
      },
    },
  );
}
