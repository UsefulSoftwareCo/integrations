/**
 * Reads an MCP server card (/.well-known/mcp/server-card.json): where the
 * server answers, and whether the owner says it needs an API key.
 *
 * Published cards follow several drafts of the format. The address is in `url`,
 * in `transport.url` or `transport.endpoint`, or in the registry's `remotes[]`;
 * a key is described in `authentication` or as a required secret header of a
 * remote.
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
  apiKey?: ApiKeyClaim;
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : value === undefined ? [] : [value]);
const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;
const MAX_HEADERS = 3;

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
  if (Object.keys(auth).some((key) => /oauth|authorization_?server|resource_?metadata/i.test(key))) return undefined;
  const bearer = words.every((word) => /^bearer$/i.test(word));
  // "Bearer" is also how an OAuth access token is sent.
  if (bearer && /oauth/i.test(JSON.stringify(auth))) return undefined;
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
    if (typeof value !== "string" || !value.trim() || /[{}]/.test(value)) return undefined;
    try {
      const absolute = /^https?:\/\//i.test(value) ? (new URL(value), value) : new URL(value, cardUrl).toString();
      return /^https?:/i.test(absolute) ? absolute : undefined;
    } catch {
      return undefined;
    }
  };
  const transport = isObject(doc.transport) ? doc.transport : {};
  const remotes = list(doc.remotes).filter(isObject);
  const main = [doc.url, transport.url, transport.endpoint].map(address).find(Boolean);
  const url = main ?? address(remotes[0]?.url);
  if (!url) return undefined;
  const alternates = [transport.url, transport.endpoint, transport.fallbackUrl, transport.alternateEndpoint]
    .map(address)
    .filter((other): other is string => !!other && other !== url);
  const remote = remotes.find((r) => address(r.url) === url);
  const apiKey = authenticationClaim(doc.authentication) ?? (doc.authentication === undefined && remote ? remoteClaim(remote) : undefined);
  return { url, documented: address(doc.url) !== undefined, alternates, ...(apiKey ? { apiKey } : {}) };
}
