import { expect, test } from 'bun:test';
import { allowed, robotsFetcher, rulesFor } from '../scripts/robots.ts';
import { report, runnerSync } from '../scripts/runner-sync.ts';
import { CRAWLER_USER_AGENT } from '../server/sources/public-rentals.ts';
import { decodeSourceImport } from '../src/source-import.ts';

const ROBOTS = `
User-agent: GPTBot
Disallow: /

User-agent: *
Allow: /core/*.css$
Disallow: /core/
Disallow: /search/
Disallow: /*?sort=   # sorted copies
Disallow:
`;

test('robots.txt rules follow RFC 9309: the longest match wins, Allow wins a tie, and * and $ work', () => {
  const rules = rulesFor(ROBOTS);
  expect(allowed(rules, '/apartments-for-rent/ny')).toBe(true);
  expect(allowed(rules, '/search/new-york')).toBe(false);
  expect(allowed(rules, '/search?city=nyc'), 'Disallow: /search/ leaves /search? alone').toBe(true);
  expect(allowed(rules, '/core/app.js')).toBe(false);
  expect(allowed(rules, '/core/app.css')).toBe(true);
  expect(allowed(rules, '/core/app.css?v=2'), '$ anchors the end').toBe(false);
  expect(allowed(rules, '/ny?sort=price')).toBe(false);
  expect(allowed(rulesFor('User-agent: *\nDisallow: /a\nAllow: /a'), '/a'), 'Allow wins a tie').toBe(true);
  // A group naming the crawler replaces the * group.
  const named = rulesFor('User-agent: *\nDisallow: /\n\nUser-agent: Apartment-Search\nUser-agent: other\nDisallow: /private');
  expect(allowed(named, '/listings')).toBe(true);
  expect(allowed(named, '/private/1')).toBe(false);
  expect(rulesFor('Disallow: /orphan\nnot a rule'), 'a rule outside any group is ignored').toEqual([]);
});

test('the robots fetcher names the crawler, reads robots.txt once per site, and refuses disallowed pages', async () => {
  const requests: { url: string; agent: string | null }[] = [];
  const sites: Record<string, Response | Error> = {
    'https://open.test/robots.txt': new Response(ROBOTS),
    'https://none.test/robots.txt': new Response('', { status: 404 }),
    'https://walled.test/robots.txt': new Response('', { status: 403 }),
    'https://challenge.test/robots.txt': new Response('<!doctype html><html><title>Client Challenge</title>'),
    'https://down.test/robots.txt': new Error('connection reset'),
  };
  const fetcher = robotsFetcher(async (url, init) => {
    requests.push({ url, agent: new Headers(init?.headers).get('User-Agent') });
    const answer = sites[url];
    if (answer instanceof Error) throw answer;
    return answer?.clone() ?? new Response('page');
  });
  expect(await (await fetcher('https://open.test/ny')).text()).toBe('page');
  await fetcher('https://open.test/nj', { headers: { 'User-Agent': 'kept' } });
  await expect(fetcher('https://open.test/search/ny')).rejects.toThrow("open.test's robots.txt disallows /search/ny.");
  await fetcher('https://none.test/anything');
  for (const site of ['walled', 'challenge', 'down'])
    await expect(fetcher(`https://${site}.test/ny`)).rejects.toMatchObject({ code: 'robots_disallowed' });
  expect(requests.filter(({ url }) => url === 'https://open.test/robots.txt')).toHaveLength(1);
  expect(requests.find(({ url }) => url === 'https://open.test/ny')?.agent).toBe(CRAWLER_USER_AGENT);
  expect(requests.find(({ url }) => url === 'https://open.test/nj')?.agent).toBe('kept');
  expect(requests.some(({ url }) => url.endsWith('/search/ny') || url.startsWith('https://walled.test/ny'))).toBe(false);
});

test('the runner sync reads only sources whose resync failed, uploads each alone, and reports refusals', async () => {
  const uploads: Record<string, unknown>[] = [];
  const app = async (url: string, init?: RequestInit) => {
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer token');
    if (url.endsWith('/api/config'))
      return Response.json({
        refresh: {
          sources: [
            { id: 'zillow-live', status: 'failed' },
            { id: 'hotpads-live', status: 'failed' },
            { id: 'apartmentlist-live', status: 'updated', updatedAt: new Date().toISOString() },
            { id: 'bozzuto-live', status: 'updated', updatedAt: '2026-11-01T00:00:00Z' },
            { id: 'related-live', status: 'failed' },
          ],
        },
      });
    const body = JSON.parse(String(init?.body)) as { source: string; payload: string };
    uploads.push({ source: body.source, data: decodeSourceImport(body) });
    return Response.json({ state: uploads.length === 1 ? 'complete' : 'running' });
  };
  // The site fetcher is what each reader is given; these answers stand in for the sites.
  const site = async (url: string) => {
    if (url.includes('zillow')) return new Response('refused', { status: 403 });
    if (url.includes('hotpads')) throw Object.assign(new Error('robots'), { code: 'robots_disallowed' });
    if (url.includes('bozzuto')) return new Response('<html>no listings here</html>');
    return new Response('<html></html>');
  };
  const outcomes = await runnerSync({ token: 'token', origin: 'https://app.test', fetcher: app, siteFetcher: site });
  expect(outcomes.map(({ id, state }) => [id, state])).toEqual([
    ['zillow-live', 'refused'],
    ['hotpads-live', 'refused'],
    ['apartmentlist-live', 'current'],
    ['bozzuto-live', 'failed'],
    ['related-live', 'failed'],
  ]);
  expect(uploads).toEqual([]);
  expect(report(outcomes).failed).toBe(true);
  expect(report(outcomes).text).toContain('| zillow-live | refused |');
  expect(report(outcomes.filter(({ state }) => state !== 'failed')).failed, 'a refusal is not a failure').toBe(false);
});

test('the runner sync uploads what a reader found, and says when another resync held the lock', async () => {
  const uploads: { source: string; data: Record<string, unknown> }[] = [];
  const answers = ['complete', 'running'];
  const app = async (url: string, init?: RequestInit) => {
    if (url.endsWith('/api/config')) return Response.json({});
    const body = JSON.parse(String(init?.body)) as { source: string; payload: string };
    uploads.push({ source: body.source, data: decodeSourceImport(body) });
    return Response.json({ state: answers.shift() });
  };
  const sources = await import('../server/sources/direct-rentals.ts');
  const real = sources.DIRECT_RENTAL_SOURCES.filter(({ id }) => id === 'apartmentlist-live' || id === 'bozzuto-live');
  const loads = real.map((source) => source.load);
  const listing = { id: 'x:1' };
  real[0]!.load = async () => ({ listings: [listing], pages: 60 }) as never;
  real[1]!.load = async () => ({ listings: [listing], pages: 1 }) as never;
  try {
    const outcomes = await runnerSync({
      token: 'token',
      origin: 'https://app.test',
      fetcher: app,
      siteFetcher: async () => new Response(''),
      ids: ['apartmentlist-live', 'bozzuto-live'],
    });
    expect(outcomes).toEqual([
      { id: 'apartmentlist-live', state: 'uploaded', detail: '1 listings' },
      { id: 'bozzuto-live', state: 'failed', detail: 'another resync was running; tomorrow’s run will try again' },
    ]);
    expect(uploads.map(({ source }) => source)).toEqual(['apartmentlist-live', 'bozzuto-live']);
    expect(Object.keys(uploads[0]!.data)).toEqual(['apartmentlist-live']);
    // An upload Walkup would refuse for its size is not sent.
    // Random text, since the upload is compressed.
    const noise = Array.from(crypto.getRandomValues(new Uint8Array(2_000_000)), (byte) => byte.toString(36)).join('');
    real[0]!.load = async () => ({ listings: [{ id: noise }], pages: 60 }) as never;
    const big = await runnerSync({
      token: 'token',
      origin: 'https://app.test',
      fetcher: app,
      ids: ['apartmentlist-live'],
      siteFetcher: async () => new Response(''),
    });
    expect(big[0]?.detail).toBe('the upload is larger than Walkup accepts');
  } finally {
    real.forEach((source, index) => (source.load = loads[index]!));
  }
  await expect(runnerSync({ token: '', origin: 'https://app.test' })).rejects.toThrow('The app access token is required.');
  await expect(runnerSync({ token: 'token', origin: 'https://app.test', fetcher: app, ids: ['nope'] })).rejects.toThrow(
    'Unknown source nope.',
  );
  await expect(
    runnerSync({ token: 'token', origin: 'https://app.test', fetcher: async () => new Response('', { status: 401 }) }),
  ).rejects.toThrow('Walkup returned HTTP 401 for /api/config.');
});
