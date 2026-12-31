import awesomerepos from "../../curated/awesomerepos.json";
import blooio from "../../curated/blooio.json";
import cashfree from "../../curated/cashfree.json";
import datacircle from "../../curated/datacircle.json";
import featurebase from "../../curated/featurebase.json";
import githubIbm from "../../curated/github-ibm.json";
import google from "../../curated/google.json";
import grafanaCloud from "../../curated/grafana-cloud.json";
import thrivedesk from "../../curated/thrivedesk.json";
import webability from "../../curated/webability.json";
import type { AuthStatus, Credential, DiscoveryResult, Mechanics } from "./discovery-schema.ts";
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

interface CuratedRecord {
  slug: string;
  name: string;
  tagline: string;
  description: string;
  domain: string;
  auth: { methods: { type: string; label: string; note: string }[]; guide: string };
  interfaces: { format: string; name: string; endpoint?: string; spec?: string; auth: string; docs?: string; slug?: string }[];
  links: { docs: string };
}

const CREDENTIALS: Record<string, { id: string; type: Credential["type"]; mechanics: Mechanics }> = {
  oauth2: { id: "oauth", type: "oauth2", mechanics: { source: "well-known" } },
  api_key: { id: "api_key", type: "api_key", mechanics: { source: "http", in: "header", headerName: "Authorization", scheme: "Bearer" } },
};
const ACCEPTS: Record<string, string[]> = { oauth: ["oauth2"], api_key: ["api_key"], mixed: ["oauth2", "api_key"] };

/** A curated record's hosted MCP servers and specified APIs, with the sign-in each one takes. */
function curatedPage(record: CuratedRecord, summary = record.tagline): [string, DiscoveryResult] {
  const prefix = record.slug.replaceAll("-", "_");
  const open = record.auth.methods.some((method) => method.type === "none");
  const credentials: Record<string, Credential> = {};
  const surfaces: DiscoveryResult["surfaces"][number][] = [];
  for (const i of record.interfaces) {
    if (!i.endpoint || (i.format !== "mcp" && !i.spec)) continue;
    const docs = i.docs ?? record.links.docs;
    const basis = { via: "discovered", evidence: [docs] } as const;
    const methods = record.auth.methods.filter((method) => ACCEPTS[i.auth]?.includes(method.type));
    for (const method of methods) {
      const { id, type } = CREDENTIALS[method.type];
      credentials[`${prefix}_${id}`] = { type, label: `${record.name}: ${method.label}`, setup: `${method.note}\n\n${record.auth.guide}` };
    }
    // Nothing is required where a server that takes several sign-ins also works without an account.
    const auth: AuthStatus = i.auth === "none" || (open && i.auth === "mixed")
      ? { status: "none", basis }
      : { status: "required", entries: methods.map((method) => ({ basis, use: [{ id: `${prefix}_${CREDENTIALS[method.type].id}`, mechanics: CREDENTIALS[method.type].mechanics }] })) };
    const shared = { name: i.name, slug: i.slug ?? `${record.slug}-${i.format === "mcp" ? "mcp" : "api"}`, url: i.endpoint, docs, basis, auth };
    surfaces.push(i.format === "mcp"
      ? { ...shared, type: "mcp", transports: ["streamable-http"] }
      : { ...shared, type: "http", spec: i.spec });
  }
  return [record.domain, { version: 3, domain: record.domain, description: record.description, summary, credentials, surfaces }];
}

// Only opt in interfaces with verified locators, stable page slugs and complete
// credential bindings. The search catalog alone doesn't carry all three.
const verified = new Map<string, DiscoveryResult>([
  ...[awesomerepos, blooio, cashfree, datacircle, thrivedesk, webability].map((record) => curatedPage(record)),
  // The saved lookup lists Grafana's HTTP API, its command-line tools and the self-managed MCP server.
  curatedPage(grafanaCloud, "Grafana Cloud hosts an MCP server with a browser sign-in. Grafana also documents HTTP APIs, an MCP server to run yourself, and the k6 and gcx command-line tools."),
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
    // A catalog record can have the API's description but not its address.
    if (!candidate.url && "spec" in surface && surface.spec === candidate.spec) return true;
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
