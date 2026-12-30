/**
 * Server pages that got a new address. moved-pages.json lists, per domain, the
 * old slug and the new one. An entry belongs there only when both are clearly
 * the same server, API or command line tool.
 */
import moved from "../../moved-pages.json";

const list: Record<string, Record<string, string>> = moved;

/** The page's new slug, if the list has one and that page exists. */
export function movedPage(domain: string, slug: string, exists: (slug: string) => boolean): string | undefined {
  if (!Object.hasOwn(list, domain) || !Object.hasOwn(list[domain], slug)) return undefined;
  const to = list[domain][slug];
  return exists(to) ? to : undefined;
}
