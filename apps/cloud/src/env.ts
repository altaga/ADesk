export interface Env {
  DB: D1Database;
  NODE_RELAY: DurableObjectNamespace;
  AGENT_TASK: DurableObjectNamespace;
  AI: Ai;
  ADESK_BRIDGE_SECRET: string;
  /** Forge app ARI for FIT audience verification. Defaults to the registered ARI if unset. */
  FORGE_APP_ARI?: string;
  ALLOWED_ORIGINS?: string;
  /**
   * Optional comma-separated node IDs that every installation may use as a guest, such as
   * one pre-paired evaluation node. Set as a Worker secret. Unset shares nothing.
   */
  ADESK_SHARED_NODE_IDS?: string;
}
