/** Human-readable outcome of an approved EdgeOps action, rendered by Rovo as markdown. */

const MAX_DIFF_CHARS = 1500;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

/** Only the changed lines: hunk headers and context make the chat hard to read. */
function changedLines(diff: unknown): string {
  if (typeof diff !== "string") return "";
  return diff
    .split("\n")
    .filter((line) => /^[+-](?![+-]{2} )/.test(line))
    .join("\n")
    .slice(0, MAX_DIFF_CHARS);
}

export function formatExecutionResult(
  action: string,
  inner: Record<string, unknown>,
  ok: boolean,
  nodeId: string,
  approvalId: string,
): string {
  const result = record(inner.result);
  const relPath = typeof result.rel_path === "string" ? result.rel_path : "";
  const flashed = result.flashed === true || (action === "firmware_ota" && ok);
  const changes = changedLines(result.diff);

  let title = ok ? "Action completed" : "Action incomplete";
  const steps: string[] = [];
  if (action === "firmware_ota") {
    title = ok ? "Repair applied to the device" : "Repair did not reach the device";
    if (result.applied === true && relPath) steps.push(`Updated \`${relPath}\``);
    if (result.verified_build === true || record(result.patch).verified_build === true) steps.push("Compiled successfully");
    steps.push(flashed ? "Flashed to the M5Core over OTA" : "**Not flashed**: the device is unchanged");
  } else if (action === "firmware_codegen") {
    title = ok ? "Code change prepared" : "Code change failed";
    if (relPath) steps.push(`Proposed a change to \`${relPath}\``);
    steps.push("**Not flashed**: the device is unchanged");
  }

  if (action === "recover_kiosk") {
    title = ok ? "Kiosk service recovered" : "Kiosk service did not start";
    steps.push(ok ? "The kiosk service is running again" : "**Still stopped**: the node could not start the service");
    if (ok && typeof result.pid === "number") steps.push(`Process ID ${result.pid}`);
  }

  return [
    `## ${title}`,
    "",
    ...steps.map((step) => `- ${step}`),
    ...(changes ? ["", "### What changed", "", "```diff", changes, "```"] : []),
    ...(flashed ? ["", "The device restarts now. Its status turns healthy within about two minutes."] : []),
    "",
    `Node \`${nodeId}\` · Approval \`${approvalId}\``,
  ].join("\n");
}

/** Turns an edge-api error body into one sentence instead of raw JSON. */
export function describeExecutionError(body: string): string {
  try {
    const detail = record(record(JSON.parse(body)).detail);
    const message = typeof detail.message === "string" ? detail.message : "";
    const code = typeof detail.code === "string" ? detail.code : "";
    if (message || code) return [message, code ? `(\`${code}\`)` : ""].filter(Boolean).join(" ");
  } catch {
    // Not JSON: fall through to the raw text.
  }
  return body.slice(0, 300) || "No details returned.";
}
