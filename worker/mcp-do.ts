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
import { mcpHandler } from "./registry.ts";

export class McpDurableObject {
  readonly #storage: LedgerStorage;

  constructor(state: { storage: LedgerStorage }, _env: unknown) {
    this.#storage = state.storage;
  }

  async fetch(request: Request): Promise<Response> {
    if (isLedgerRequest(request)) return Response.json(await applyToLedger(this.#storage, await request.json()));
    return mcpHandler(request);
  }
}
