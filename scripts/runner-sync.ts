#!/usr/bin/env bun
/**
 * Reads the sites that refuse requests from Cloudflare's servers but answer GitHub's, and uploads what each one
 * listed to Walkup. It runs each night after the 1 AM resync (.github/workflows/runner-sync.yml), and reads a
 * site only when that night's resync of it failed or its listings are more than 20 hours old.
 *
 * It reads politely or not at all:
 *   - every request names the crawler (CRAWLER_USER_AGENT), and nothing pretends to be a browser;
 *   - each site's robots.txt is read first, and a page it disallows is never requested (scripts/robots.ts);
 *   - a site that refuses the runner too (HTTP 403, 405 or 429, or a bot challenge) is reported and left alone,
 *     with no retry, no proxy and no other way round it.
 *
 *   APARTMENT_SEARCH_ORIGIN=https://apartments.5thof6.com bun scripts/runner-sync.ts < token-file
 */
import { DIRECT_RENTAL_SOURCES } from '../server/sources/direct-rentals.ts';
import { RUNNER_SOURCE_IDS } from '../server/sources/source-registry.ts';
import { encodeSourceImport } from '../src/source-import.ts';
import type { FetchTransport } from '../src/fetch-type.ts';
import { isBlocked } from './check-sources.ts';
import { robotsFetcher } from './robots.ts';
import { appOrigin, MAX_IMPORT_BYTES } from './sync-streeteasy.ts';

const STALE_AFTER_MS = 20 * 60 * 60_000;

type SourceStatus = { id: string; status?: string; updatedAt?: string; listingCount?: number };
type AppResponse = { state?: string; refresh?: { sources: SourceStatus[] } };
export type RunnerOutcome = { id: string; state: 'uploaded' | 'current' | 'refused' | 'failed'; detail: string };

export async function runnerSync({
  token,
  origin,
  fetcher = fetch,
  siteFetcher = robotsFetcher(fetcher),
  now = new Date(),
  ids = [...RUNNER_SOURCE_IDS],
}: {
  token: string;
  origin: string;
  fetcher?: FetchTransport;
  siteFetcher?: FetchTransport;
  now?: Date;
  ids?: string[];
}) {
  if (!token || /[\r\n]/.test(token)) throw new Error('The app access token is required.');
  async function app(path: string, body?: string) {
    const response = await fetcher(origin + path, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok) throw new Error('Walkup returned HTTP ' + response.status + ' for ' + path + '.');
    return (await response.json()) as AppResponse;
  }
  const statuses = new Map(((await app('/api/config')).refresh?.sources ?? []).map((source) => [source.id, source]));
  const outcomes: RunnerOutcome[] = [];
  for (const id of ids) {
    const source = DIRECT_RENTAL_SOURCES.find((item) => item.id === id);
    if (!source) throw new Error(`Unknown source ${id}.`);
    const status = statuses.get(id);
    // The Worker's own read wins: the runner fills in a source that failed, or one no resync has read for 20 hours
    // (a blocked source is not asked during a resync, so only the runner keeps it current).
    if (status && status.status !== 'failed' && now.getTime() - Date.parse(status.updatedAt ?? '') < STALE_AFTER_MS) {
      outcomes.push({ id, state: 'current', detail: `up to date (${status.status ?? 'unknown'})` });
      continue;
    }
    let data;
    try {
      data = await source.load(siteFetcher, now);
    } catch (error) {
      const refused = isBlocked(error) || (error instanceof Error && 'code' in error && error.code === 'robots_disallowed');
      outcomes.push({ id, state: refused ? 'refused' : 'failed', detail: error instanceof Error ? error.message : String(error) });
      continue;
    }
    if (!data.listings.length) {
      outcomes.push({ id, state: 'failed', detail: 'no listings' });
      continue;
    }
    const body = JSON.stringify({ ...encodeSourceImport({ [id]: data }), source: id });
    if (new TextEncoder().encode(body).length > MAX_IMPORT_BYTES) {
      outcomes.push({ id, state: 'failed', detail: 'the upload is larger than Walkup accepts' });
      continue;
    }
    const result = await app('/api/refresh', body);
    outcomes.push(
      result.state === 'running'
        ? { id, state: 'failed', detail: 'another resync was running; tomorrow’s run will try again' }
        : { id, state: 'uploaded', detail: `${data.listings.length} listings` },
    );
  }
  return outcomes;
}

/** Fails the run when a reader broke or an upload failed; a site that refuses is reported, not a failure. */
export function report(outcomes: RunnerOutcome[]) {
  const lines = ['| Source | State | Detail |', '| --- | --- | --- |', ...outcomes.map((o) => `| ${o.id} | ${o.state} | ${o.detail} |`)];
  return { text: lines.join('\n'), failed: outcomes.some(({ state }) => state === 'failed') };
}

if (import.meta.main) {
  const token = (await Bun.stdin.text()).trim();
  const outcomes = await runnerSync({ token, origin: appOrigin(process.env.APARTMENT_SEARCH_ORIGIN) });
  const { text, failed } = report(outcomes);
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) await Bun.write(process.env.GITHUB_STEP_SUMMARY, text + '\n');
  if (failed) process.exit(1);
}
