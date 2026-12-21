/**
 * Shared edge nodes.
 *
 * A node belongs to the one Atlassian site that paired it. An operator can list node IDs in
 * the Worker secret ADESK_SHARED_NODE_IDS to make those nodes usable from every site where
 * the app is installed, such as one pre-paired evaluation node for Codegeist judges.
 *
 * The site that paired a shared node keeps full access to it. Every other site is a guest
 * and gets a fixed route set: telemetry, workspace reads, chat and tool runs, guarded
 * commands, read-only diagnosis and the stand-in kiosk process. Firmware builds, OTA,
 * patches, rollbacks, firmware decisions and monitor resets stay with the owner site.
 *
 * Unset configuration shares nothing, and malformed entries are ignored (fail closed).
 */

const NODE_ID_RE = /^node_[a-f0-9]{16}$/;
const MAX_SHARED_NODES = 3;

const GUEST_GET_ROUTES: ReadonlySet<string> = new Set([
  "/health",
  "/api/telemetry",
  "/api/ollama/models",
  "/api/workspace/list",
  "/api/workspace/file",
  "/api/demo/kiosk/status",
  "/api/ota/m5core/status",
  "/api/watchdog/status",
  "/api/watchdog/usb",
  "/api/security/forensics",
]);

const GUEST_POST_ROUTES: ReadonlySet<string> = new Set([
  "/api/router/decide",
  "/api/chat/turn",
  "/api/tools/parse-and-run",
  "/api/actions/execute",
  "/api/agent/analyze",
  "/api/demo/kiosk/fault",
  "/api/demo/kiosk/recover",
]);

/** The only firmware-agent decision a guest site may run on a shared node. */
const GUEST_DECISION_ACTIONS: ReadonlySet<string> = new Set(["recover_kiosk"]);

/** Payload fields that point the node at a device or a file; guests never send them. */
const GUEST_STRIPPED_FIELDS = ["target_host", "rel_path", "instruction"] as const;

export const GUEST_FIRMWARE_MESSAGE =
  "Firmware changes and OTA updates run only on edge nodes paired with your site. " +
  "This shared node runs diagnosis, guarded commands and kiosk recovery.";

export function parseSharedNodeIds(raw: string | undefined): ReadonlySet<string> {
  const ids = new Set<string>();
  if (!raw) {
    return ids;
  }
  for (const part of raw.split(",")) {
    if (ids.size >= MAX_SHARED_NODES) {
      break;
    }
    const id = part.trim();
    if (NODE_ID_RE.test(id)) {
      ids.add(id);
    }
  }
  return ids;
}

export function isGuestDecisionAction(action: string | undefined): boolean {
  return typeof action === "string" && GUEST_DECISION_ACTIONS.has(action);
}

export type GuestProxyDecision =
  | { allowed: true; payload: unknown }
  | { allowed: false; message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function withoutDeviceFields(payload: unknown): unknown {
  if (!isRecord(payload)) {
    return payload;
  }
  const copy: Record<string, unknown> = { ...payload };
  for (const field of GUEST_STRIPPED_FIELDS) {
    delete copy[field];
  }
  return copy;
}

/**
 * Decide whether a guest site may send this proxied request to a shared node.
 * `targetPath` has already passed the relay's path validation.
 */
export function guestProxyDecision(method: string, targetPath: string, payload: unknown): GuestProxyDecision {
  const queryStart = targetPath.indexOf("?");
  const pathname = queryStart >= 0 ? targetPath.slice(0, queryStart) : targetPath;

  if (method === "GET" && GUEST_GET_ROUTES.has(pathname)) {
    return { allowed: true, payload };
  }
  if (method === "POST" && GUEST_POST_ROUTES.has(pathname)) {
    return { allowed: true, payload: pathname === "/api/agent/analyze" ? withoutDeviceFields(payload) : payload };
  }
  if (method === "POST" && pathname === "/api/agent/execute-decision") {
    const action = isRecord(payload) && typeof payload.action_type === "string" ? payload.action_type : undefined;
    if (isGuestDecisionAction(action)) {
      return { allowed: true, payload: withoutDeviceFields(payload) };
    }
    return { allowed: false, message: GUEST_FIRMWARE_MESSAGE };
  }
  return { allowed: false, message: "This route runs only on edge nodes paired with your site." };
}
