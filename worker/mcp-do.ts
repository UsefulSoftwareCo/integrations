/**
 * Durable Object that hosts the MCP server.
 *
 * Effect's McpServer keeps client sessions in an in-memory Map (created on
 * `initialize`, required by `tools/call`). Plain Workers are stateless across
 * requests, so the session is lost between calls. A Durable Object is a single
 * persistent instance — routing all /mcp traffic to one DO keeps the session
 * map alive across requests, which is how MCP-over-HTTP works on Cloudflare.
 *
 * A second instance keeps the mapping budget's ledger. Only the Worker can ask
 * for it: the public route forwards nothing but its own host's /mcp.
 */
import { applyToLedger, isLedgerRequest, type LedgerStorage } from "./mapping-budget.ts";
import { wireOwnSite } from "./own-site.ts";
import { mcpHandler } from "./registry.ts";
import type { Env } from "./env.ts";

export class McpDurableObject {
  readonly #storage: LedgerStorage;
  #lastEntry: Promise<unknown> = Promise.resolve();

  constructor(state: { storage: LedgerStorage }, env: Env) {
    this.#storage = state.storage;
    wireOwnSite(env);
  }

  async fetch(request: Request): Promise<Response> {
    if (isLedgerRequest(request)) {
      const body = await request.json();
      // One entry at a time: each is a read followed by a write.
      const entry = this.#lastEntry.catch(() => {}).then(() => applyToLedger(this.#storage, body));
      this.#lastEntry = entry;
      return Response.json(await entry);
    }
    return mcpHandler(request);
  }
}
