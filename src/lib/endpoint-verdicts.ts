/**
 * Probe verdicts applied to discovery documents.
 *
 * WHY. `authStatus: "none"` on an MCP surface is model-authored: the discovery
 * loop records what the docs said, and nothing confirmed it on the wire. The
 * repo keeps a probe cache (output/mcp-endpoints.json, written by
 * scripts/verify-mcp-endpoints.ts) that says what each endpoint actually did
 * when sent an unauthenticated `initialize`. Until now only the search feeds
 * read it; the domain and surface pages rendered straight from KV.
 *
 * This module is the one place that turns a verdict into a published fact:
 *   - dead (404/410, no such host, refused) → the MCP surface is dropped
 *   - unusable URL ({placeholder}, loopback)  → published without the URL: a
 *     self-hosted server has no shared address, but its docs and sign-in are
 *     real. Dropped only when it has neither
 *   - none + auth (the server answered 401/403) → the docs were wrong: `unknown`
 *   - none + live/unknown/unprobed → stays `none` with its `discovered` basis
 *
 * A live verdict does NOT upgrade a claim to `detected`. A clean `initialize`
 * proves a server exists, not that its tools run without credentials: Google's
 * MCP endpoints answer `initialize` and `tools/list` unauthenticated and only
 * reject the tool call (issue #69). Public-ness has no cheap probe, so a
 * docs-sourced `none` keeps its lower-rank `discovered` basis and the page
 * labels it as documented rather than verified.
 *
 * Only `none` claims are touched. `required` and `unknown` carry no public
 * claim to contradict. Only MCP surfaces are touched: the probe covers nothing else.
 */
import verdictsJson from "../../output/mcp-endpoints.json";
import type { AuthStatus, Basis } from "./discovery-schema.ts";

export type EndpointStatus = "live" | "auth" | "dead" | "unknown";

export interface EndpointVerdict {
  readonly status: EndpointStatus;
  readonly detail: string;
  /** The endpoint publishes RFC 9728 protected-resource metadata naming an
   *  authorization server (see scripts/verify-mcp-endpoints.ts). */
  readonly oauth?: true;
  readonly checkedAt: string;
}

const verdicts: Record<string, EndpointVerdict> = (verdictsJson as { endpoints: Record<string, EndpointVerdict> }).endpoints;

export function endpointVerdict(url: string | undefined): EndpointVerdict | undefined {
  const key = url?.trim();
  return key ? verdicts[key] : undefined;
}

/** Whether the probe found OAuth protected-resource metadata for an MCP
 *  endpoint. A fact about the wire, so it holds even where the endpoint
 *  answers an unauthenticated `initialize` (Gorgias does) and the status alone
 *  says nothing about credentials. */
export function declaresOAuth(url: string | undefined): boolean {
  return endpointVerdict(url)?.oauth === true;
}

/** An address nobody else can connect to, whatever a probe says: an unsubstituted
 *  `{placeholder}` copied out of docs, or a loopback address that could only
 *  ever have meant the author's own machine. */
export function isUnusableEndpoint(url: string): boolean {
  if (/[{}]/.test(url)) return true;
  // oxlint-disable-next-line executor/no-try-catch-or-throw -- boundary: URL parsing reports failure by throwing
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host.endsWith(".local");
  } catch {
    return true;
  }
}

/** Whether a search feed may list this MCP endpoint. Only a positive denial
 *  removes a record: a timeout or a 5xx means the service had a bad minute. */
export function isPublishableMcpUrl(url: string | undefined): boolean {
  const key = url?.trim();
  if (!key) return true;
  if (isUnusableEndpoint(key)) return false;
  return verdicts[key]?.status !== "dead";
}

/** The auth status a `none` MCP claim is allowed to publish, given the probe:
 *  a server that demanded credentials contradicts the docs, so the claim
 *  becomes `unknown`. Anything else leaves the claim and its basis alone. */
export function verifiedMcpAuth(url: string | undefined, auth: AuthStatus): AuthStatus {
  // Old KV rows predate the strict envelope and can arrive without an auth
  // claim at all. There is then nothing to correct — and a throw here would
  // blank the whole document for the page reading it.
  if (auth?.status !== "none") return auth;
  if (auth.basis.via === "detected") return auth;
  return endpointVerdict(url)?.status === "auth" ? { status: "unknown" } : auth;
}

/** Structural, not `Pick<Surface, …>`: the render paths carry the widened view
 *  type (surface-view.ts — `type: string`, per-kind fields optional), and both
 *  it and the strict wire union must be correctable in place. */
type SurfaceLike = { readonly type?: string; readonly url?: string; readonly docs?: string; readonly basis?: Basis; readonly auth: AuthStatus };

/** A sign-in without its detected parts. */
function documentedAuth(auth: AuthStatus): AuthStatus {
  if (auth?.status === "none") return auth.basis.via === "detected" ? { status: "unknown" } : auth;
  if (auth?.status !== "required") return auth;
  const entries = auth.entries.filter((entry) => entry.basis.via !== "detected");
  return entries.length > 0 || auth.entries.length === 0 ? { ...auth, entries } : { status: "unknown" };
}

/** A server without one shared address, such as one people host themselves: its
 *  docs and sign-in, but no URL. The lookup marks every address it tried as
 *  detected, so that mark goes too. Undefined when nothing is left to show. */
function withoutAddress<S extends SurfaceLike>(surface: S, address: string): S | undefined {
  const { url: _address, ...rest } = surface;
  // A detected sign-in may be the parent domain's. Only a refusal at this very
  // address, as in `https://mcp.example.com/{project}`, shows that it is the server's.
  const asked = endpointVerdict(address)?.status === "auth";
  const auth = verifiedMcpAuth(address, asked ? surface.auth : documentedAuth(surface.auth));
  if (!surface.docs && (auth?.status ?? "unknown") === "unknown") return undefined;
  const basis: Basis | undefined =
    surface.basis?.via === "detected" ? { via: "discovered", evidence: surface.docs ? [surface.docs] : [] } : surface.basis;
  return { ...rest, auth, ...(basis ? { basis } : {}) } as S;
}

/** Apply the probe verdicts to a surface list: drop dead MCP endpoints, publish
 *  servers people host themselves without an address, and downgrade unverified
 *  public claims. Non-MCP surfaces pass through untouched. */
export function applyEndpointVerdicts<S extends SurfaceLike>(surfaces: readonly S[]): S[] {
  const out: S[] = [];
  for (const s of surfaces) {
    if (s.type !== "mcp") {
      out.push(s);
      continue;
    }
    const url = s.url?.trim();
    if (url && isUnusableEndpoint(url)) {
      const shown = withoutAddress(s, url);
      if (shown) out.push(shown);
      continue;
    }
    if (!isPublishableMcpUrl(s.url)) continue;
    const auth = verifiedMcpAuth(s.url, s.auth);
    out.push(auth === s.auth ? s : { ...s, auth });
  }
  return out;
}
