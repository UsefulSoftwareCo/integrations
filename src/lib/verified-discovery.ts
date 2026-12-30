import featurebase from "../../curated/featurebase.json";
import githubIbm from "../../curated/github-ibm.json";
import type { DiscoveryResult } from "./discovery-schema.ts";
import type { Surface } from "./surface-view.ts";

const rest = featurebase.interfaces.find((i) => i.format === "rest")!;
const mcp = featurebase.interfaces.find((i) => i.format === "mcp")!;
const restBasis = { via: "discovered", evidence: [rest.docs] } as const;
const mcpBasis = { via: "discovered", evidence: [mcp.docs, featurebase.links.registry] } as const;
const ibmRest = githubIbm.interfaces.find((i) => i.format === "openapi")!;
const ibmBasis = { via: "discovered", evidence: [ibmRest.docs] } as const;

// Only opt in interfaces with verified locators, stable page slugs and complete
// credential bindings. The search catalog alone doesn't carry all three.
const verified = new Map<string, DiscoveryResult>([
  ["mozilla.org", {
    version: 3,
    domain: "mozilla.org",
    description: "Mozilla is the organization behind Firefox, MDN Web Docs, and related open web tooling and documentation.",
    summary: "Mozilla runs a public, experimental MCP server for MDN Web Docs. It needs no sign-in, and Mozilla says it may be withdrawn at any time.",
    credentials: {},
    surfaces: [
      {
        type: "mcp", name: "MDN MCP server", slug: "mdn-mcp-server", url: "https://mcp.mdn.mozilla.net/", docs: "https://developer.mozilla.org/en-US/mcp",
        transports: ["streamable-http"],
        basis: { via: "discovered", evidence: ["https://developer.mozilla.org/en-US/mcp"] },
        auth: { status: "none", basis: { via: "discovered", evidence: ["https://developer.mozilla.org/en-US/mcp"] } },
      },
    ],
  }],
  [featurebase.domain, {
    version: 3,
    domain: featurebase.domain,
    description: featurebase.description,
    summary: featurebase.summary,
    credentials: {
      featurebase_key: {
        type: "api_key",
        label: "Featurebase workspace API key",
        setup: "Create a key in Settings → Developers → API. Send it in the Authorization header with the Bearer prefix.",
      },
      featurebase_oauth: {
        type: "oauth2",
        label: "Featurebase OAuth 2.0",
        setup: "Add the server URL to your MCP client. Sign in to Featurebase, select your workspaces, and review the requested permissions before authorizing.",
      },
    },
    surfaces: [
      {
        type: "http", name: rest.name, slug: "featurebase-rest-api", url: rest.endpoint, docs: rest.docs,
        basis: restBasis,
        auth: { status: "required", entries: [{
          basis: restBasis,
          use: [{ id: "featurebase_key", mechanics: { source: "http", in: "header", headerName: "Authorization", scheme: "Bearer" } }],
        }] },
      },
      {
        type: "mcp", name: mcp.name, slug: "featurebase-mcp-server", url: mcp.endpoint, docs: mcp.docs,
        transports: [mcp.transport!],
        basis: mcpBasis,
        auth: { status: "required", entries: [{
          basis: mcpBasis,
          use: [{ id: "featurebase_oauth", mechanics: { source: "well-known" } }],
        }] },
      },
    ],
  }],
  // GitHub's public API description for Enterprise Server names a placeholder host, so this
  // record links the docs and gives the real address instead.
  [githubIbm.domain, {
    version: 3,
    domain: githubIbm.domain,
    description: githubIbm.description,
    summary: githubIbm.tagline,
    credentials: {
      github_ibm_token: {
        type: "api_key",
        label: githubIbm.auth.methods[0]!.label,
        setup: githubIbm.auth.methods[0]!.note,
      },
    },
    surfaces: [
      {
        type: "http", name: ibmRest.name, slug: "github-ibm-com", url: ibmRest.endpoint, docs: ibmRest.docs,
        basis: ibmBasis,
        auth: { status: "required", entries: [{
          basis: ibmBasis,
          use: [{ id: "github_ibm_token", mechanics: { source: "http", in: "header", headerName: "Authorization", scheme: "Bearer" } }],
        }] },
      },
    ],
  }],
  // Only the server for the whole API. Cloudflare's REST API, Workers bindings server and CLI
  // come from the saved lookup.
  ["cloudflare.com", {
    version: 3,
    domain: "cloudflare.com",
    description: "Cloudflare provides cloud network, security, developer compute, storage, and AI services on its global network.",
    summary: "Cloudflare offers a REST API, an MCP server for its whole API, an MCP server for Workers bindings, and the `wrangler` CLI.",
    credentials: {
      cloudflare_api_mcp_oauth: {
        type: "oauth2",
        label: "Cloudflare OAuth",
        setup: "Add the server URL to your MCP client, sign in to Cloudflare, and choose the permissions the client may use.",
      },
    },
    surfaces: [
      {
        type: "mcp", name: "Cloudflare API MCP", slug: "cloudflare-api-mcp", url: "https://mcp.cloudflare.com/mcp",
        docs: "https://developers.cloudflare.com/agents/model-context-protocol/cloudflare/servers-for-cloudflare/",
        transports: ["streamable-http"],
        basis: { via: "discovered", evidence: ["https://developers.cloudflare.com/agents/model-context-protocol/cloudflare/servers-for-cloudflare/"] },
        auth: { status: "required", entries: [{
          basis: { via: "discovered", evidence: ["https://developers.cloudflare.com/agents/model-context-protocol/cloudflare/servers-for-cloudflare/"] },
          use: [{ id: "cloudflare_api_mcp_oauth", mechanics: { source: "well-known" } }],
        }] },
      },
    ],
  }],
]);

export function verifiedDiscovery(domain: string) {
  return verified.get(domain);
}

// Match the stable slug or endpoint, including incomplete discoveries that
// have a name but no locator. Keep other products on the same domain.
export function additionalSurfaces<T extends Pick<Surface, "type" | "slug" | "url" | "spec">>(
  known: DiscoveryResult, surfaces: readonly T[],
): T[] {
  return surfaces.filter((candidate) => !known.surfaces.some((surface) => {
    if (surface.slug === candidate.slug) return true;
    if (surface.type !== candidate.type) return false;
    if (!candidate.url && !candidate.spec) return true;
    if (!("url" in surface) || !surface.url) return false;
    const url = candidate.url?.replace(/\/$/, "");
    if (surface.url === url) return true;
    // A common guess for a root-hosted MCP server is to append /mcp.
    return surface.type === "mcp" && url === `${surface.url}/mcp`;
  }));
}

export function withVerifiedSurfaces<T extends {
  surfaces?: readonly Surface[];
  credentials?: Record<string, unknown>;
  description?: string;
  summary?: string;
}>(domain: string, doc: T) {
  const known = verifiedDiscovery(domain);
  if (!known) return doc;
  return {
    ...doc,
    summary: known.summary,
    description: doc.description || known.description,
    credentials: { ...doc.credentials, ...known.credentials },
    surfaces: [...known.surfaces, ...additionalSurfaces(known, doc.surfaces ?? [])],
  };
}
