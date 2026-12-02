/**
 * Reads robots.txt the way RFC 9309 describes, so the runner sync (scripts/runner-sync.ts) never reads a page a
 * site's robots.txt disallows for it.
 */
import type { FetchTransport } from '../src/fetch-type.ts';
import { CRAWLER_USER_AGENT } from '../server/sources/public-rentals.ts';

/** The product token robots.txt groups are matched against: the name in CRAWLER_USER_AGENT. */
export const ROBOTS_TOKEN = 'apartment-search';

type Rule = { allow: boolean; pattern: string };

/** The rules for `token`: its own groups if robots.txt names it, else the `*` groups. */
export function rulesFor(text: string, token = ROBOTS_TOKEN) {
  const groups: { agents: string[]; rules: Rule[] }[] = [];
  let current: { agents: string[]; rules: Rule[] } | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim();
    const match = line.match(/^([A-Za-z-]+)\s*:\s*(.*)$/);
    if (!match) continue;
    const field = match[1]!.toLowerCase();
    const value = match[2]!.trim();
    if (field === 'user-agent') {
      // Consecutive user-agent lines share one group.
      if (!current || current.rules.length) groups.push((current = { agents: [], rules: [] }));
      current.agents.push(value.toLowerCase());
    } else if ((field === 'allow' || field === 'disallow') && current) {
      // An empty Disallow allows everything, so it adds no rule.
      if (value) current.rules.push({ allow: field === 'allow', pattern: value });
    }
  }
  const named = groups.filter(({ agents }) => agents.some((agent) => agent !== '*' && token.toLowerCase().includes(agent)));
  return (named.length ? named : groups.filter(({ agents }) => agents.includes('*'))).flatMap(({ rules }) => rules);
}

function matches(pattern: string, path: string) {
  const anchored = pattern.endsWith('$');
  const body = (anchored ? pattern.slice(0, -1) : pattern)
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp('^' + body + (anchored ? '$' : '')).test(path);
}

/** Whether `path` (with its query string) may be read: the longest matching rule wins, and Allow wins a tie. */
export function allowed(rules: Rule[], path: string) {
  let best: Rule | null = null;
  for (const rule of rules) {
    if (!matches(rule.pattern, path)) continue;
    if (!best || rule.pattern.length > best.pattern.length || (rule.pattern.length === best.pattern.length && rule.allow)) best = rule;
  }
  return best?.allow ?? true;
}

/** Raised for a page robots.txt disallows; the page is not requested. */
export class RobotsDisallowed extends Error {
  code = 'robots_disallowed';
}

/**
 * A fetcher that reads each site's robots.txt once, refuses a page it disallows, and names the crawler on each request. A site whose robots.txt
 * cannot be read (any answer but 200 or 404) is not read at all, since its rules are unknown.
 */
export function robotsFetcher(fetcher: FetchTransport): FetchTransport {
  const sites = new Map<string, Promise<Rule[] | null>>();
  const load = (origin: string) =>
    Promise.resolve(
      fetcher(origin + '/robots.txt', {
        headers: { 'User-Agent': CRAWLER_USER_AGENT },
        redirect: 'follow',
        signal: AbortSignal.timeout(20_000),
      }),
    ).then(
      async (response) => {
        if (response.status === 404) return [];
        if (!response.ok) return null;
        const text = await response.text();
        // A bot challenge in place of robots.txt means the site refuses automated requests.
        return /<html/i.test(text.slice(0, 500)) ? null : rulesFor(text);
      },
      () => null,
    );
  return async (input, init) => {
    const url = new URL(input);
    if (!sites.has(url.origin)) sites.set(url.origin, load(url.origin));
    const rules = await sites.get(url.origin)!;
    if (!rules) throw new RobotsDisallowed(`${url.hostname}'s robots.txt could not be read, so the site was not read.`);
    if (!allowed(rules, url.pathname + url.search)) throw new RobotsDisallowed(`${url.hostname}'s robots.txt disallows ${url.pathname}.`);
    // Every request names the crawler, so the site sees who is asking.
    const headers = new Headers(init?.headers);
    if (!headers.has('User-Agent')) headers.set('User-Agent', CRAWLER_USER_AGENT);
    return fetcher(input, { ...init, headers });
  };
}
