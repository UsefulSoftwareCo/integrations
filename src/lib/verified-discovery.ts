import featurebase from "../../curated/featurebase.json";
import githubIbm from "../../curated/github-ibm.json";
import google from "../../curated/google.json";
import type { DiscoveryResult } from "./discovery-schema.ts";
import type { Surface } from "./surface-view.ts";

const rest = featurebase.interfaces.find((i) => i.format === "rest")!;
const mcp = featurebase.interfaces.find((i) => i.format === "mcp")!;
const restBasis = { via: "discovered", evidence: [rest.docs] } as const;
const mcpBasis = { via: "discovered", evidence: [mcp.docs, featurebase.links.registry] } as const;
const ibmRest = githubIbm.interfaces.find((i) => i.format === "openapi")!;
const ibmBasis = { via: "discovered", evidence: [ibmRest.docs] } as const;

/** One of Google's hosted Workspace MCP servers. The product's REST API comes from the saved lookup. */
function googleServer(slug: string, domain: string, description: string, summary: string): [string, DiscoveryResult] {
  const server = google.interfaces.find((i) => i.slug === slug)!;
  const basis = { via: "discovered", evidence: [server.docs] } as const;
  return [domain, {
    version: 3,
    domain,
    description,
    summary,
    credentials: {
      google_mcp_oauth: {
        type: "oauth2",
        label: "Google OAuth client for AI agents",
        setup: "In your own Google Cloud project, turn on the product's API and its MCP API, and create an OAuth client with \"Use this client for an AI-powered agent\" selected. Give its client ID and secret to your MCP client.",
      },
    },
    surfaces: [{
      type: "mcp", name: server.name, slug, url: server.endpoint, docs: server.docs,
      transports: ["streamable-http"],
      basis,
      auth: { status: "required", entries: [{ basis, use: [{ id: "google_mcp_oauth", mechanics: { source: "well-known" } }] }] },
    }],
  }];
}

// Only opt in interfaces with verified locators, stable page slugs and complete
// credential bindings. The search catalog alone doesn't carry all three.
const verified = new Map<string, DiscoveryResult>([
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
  googleServer("google-docs-mcp", "docs.google.com", "Google Docs is Google's online document editor.", "Google Docs offers a REST API and Google's own MCP server. Both use Google OAuth 2.0."),
  googleServer("google-sheets-mcp", "sheets.google.com", "Google Sheets is Google's online spreadsheet editor.", "Google Sheets offers a REST API, with an API key for public data or Google OAuth 2.0, and Google's own MCP server, with Google OAuth 2.0."),
  googleServer("google-slides-mcp", "slides.google.com", "Google Slides is Google's online presentation editor.", "Google Slides offers a REST API and Google's own MCP server. Both use Google OAuth 2.0."),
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
