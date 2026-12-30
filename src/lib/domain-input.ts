/** Extract the hostname from a URL pasted into a domain route. */
export function domainFromUrlPath(pathname: string): string | null {
  const match = /^\/(https?):\/\/([^/]+)(?:\/.*)?$/i.exec(pathname);
  if (!match) return null;

  try {
    return new URL(`${match[1]}://${match[2]}`).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * The page to try when `/www.example.com/` was not found: the same service without "www.". Some
 * listed services really start with "www.", so this is only for a page that does not exist, and
 * never for anything below it.
 */
export function pageWithoutWww(pathname: string): string | null {
  const match = /^\/www\.([a-z0-9-]+(?:\.[a-z0-9-]+)+)\/?$/i.exec(pathname);
  return match ? `/${match[1]!.toLowerCase()}/` : null;
}
