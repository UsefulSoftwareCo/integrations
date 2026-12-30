/**
 * Reads an MCP server card (/.well-known/mcp/server-card.json): where the
 * server answers, and whether the owner says it needs an API key.
 *
 * Published cards follow several drafts of the format. The address is in `url`,
 * `serverUrl` or `endpoint`, in `transport`, or in a list such as the registry's
 * `remotes[]`; a key is described in `authentication` or as a required secret
 * header of a remote.
 */

/** One header that carries the key. Several are alternatives. */
export interface KeyHeader {
  headerName: string;
  scheme?: string;
}
export interface ApiKeyClaim {
  type: "api_key" | "bearer";
  /** Empty when the card asks for a key without saying where it goes. */
  headers: KeyHeader[];
}
export interface ServerCard {
  url: string;
  /** Whether the address is in the documented `url` field. */
  documented: boolean;
  /** Other addresses of the same server. */
  alternates: string[];
  /** Further servers the card lists. */
  others: string[];
  apiKey?: ApiKeyClaim;
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : value === undefined ? [] : [value]);
const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;
const MAX_HEADERS = 3;
const MAX_ADDRESS = 500;

const isKeyWord = (word: string): boolean => /^(api[-_ ]?key|bearer)$/i.test(word);

function header(name: unknown, scheme?: string): KeyHeader[] {
  if (typeof name !== "string" || !HEADER_NAME.test(name)) return [];
  return [{ headerName: name, ...(scheme ? { scheme } : {}) }];
}

function claim(words: string[], headers: KeyHeader[]): ApiKeyClaim {
  const bearer = words.every((word) => /^bearer$/i.test(word));
  const found = headers.length || !bearer ? headers : header("Authorization", "Bearer");
  return { type: bearer ? "bearer" : "api_key", headers: found.slice(0, MAX_HEADERS) };
}

/** The `authentication` object. A card that also offers OAuth, or calls the key
 * optional, doesn't say that a key is needed. */
function authenticationClaim(auth: unknown): ApiKeyClaim | undefined {
  if (!isObject(auth) || auth.required === false) return undefined;
  const words = [...list(auth.type), ...list(auth.schemes), ...list(auth.methods)].filter((word): word is string => typeof word === "string");
  if (!words.length || !words.every(isKeyWord)) return undefined;
  if (/oauth|authorization_?server|resource_?metadata/i.test(JSON.stringify(auth))) return undefined;
  const bearer = words.every((word) => /^bearer$/i.test(word));
  const scheme = bearer || (typeof auth.scheme === "string" && /^bearer$/i.test(auth.scheme)) ? "Bearer" : undefined;
  const names = [...list(auth.header), ...list(auth.headers), ...(auth.in === "header" ? list(auth.name) : [])];
  return claim(words, names.flatMap((name) => header(name, String(name).toLowerCase() === "authorization" ? scheme : undefined)));
}

/** A remote's required secret header, unless it carries an OAuth token. */
function remoteClaim(remote: Json): ApiKeyClaim | undefined {
  const headers = list(remote.headers).filter(isObject).filter((h) => h.isRequired === true && h.isSecret === true);
  if (headers.length !== 1 || /oauth/i.test(JSON.stringify(headers))) return undefined;
  const [{ name, value }] = headers;
  const bearer = typeof value === "string" && /^bearer /i.test(value);
  const found = header(name, bearer ? "Bearer" : undefined);
  return found.length ? claim([bearer ? "bearer" : "api_key"], found) : undefined;
}

export function readServerCard(doc: unknown, cardUrl: string): ServerCard | undefined {
  if (!isObject(doc)) return undefined;
  const address = (value: unknown): string | undefined => {
    // A template such as https://{workspace}/mcp is not an address.
    if (typeof value !== "string" || !value || value.length > MAX_ADDRESS || /[\s{}<>`]/.test(value)) return undefined;
    try {
      const url = new URL(value, cardUrl);
      if (!/^https?:$/.test(url.protocol) || url.username || url.password) return undefined;
      return /^https?:\/\//i.test(value) ? value : url.toString();
    } catch {
      return undefined;
    }
  };
  const transport = isObject(doc.transport) ? doc.transport : {};
  const remotes = list(doc.remotes).filter(isObject);
  const listed = [doc.transports, doc.endpoints, doc.servers].flatMap(list).filter(isObject);
  const known = (values: unknown[]) => [...new Set(values.map(address).filter((value): value is string => !!value))];
  const single = known([doc.url, transport.url, transport.endpoint, doc.serverUrl, doc.endpoint]);
  const several = known([...remotes, ...listed].flatMap((entry) => [entry.url, entry.endpoint]));
  const url = single[0] ?? several[0];
  if (!url) return undefined;
  const alternates = known([...single, transport.fallbackUrl, transport.alternateEndpoint]).filter((other) => other !== url);
  const others = several.filter((other) => other !== url && !alternates.includes(other));
  const remote = remotes.find((r) => address(r.url) === url);
  const apiKey = authenticationClaim(doc.authentication) ?? (doc.authentication === undefined && remote ? remoteClaim(remote) : undefined);
  return { url, documented: address(doc.url) !== undefined, alternates, others, ...(apiKey ? { apiKey } : {}) };
}
