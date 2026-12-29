// SPDX-License-Identifier: GPL-3.0-only

import { MAX_BODY, MAX_ENTRY_KEY, MAX_SOURCES, MAX_TITLE } from './Feeds';
import type { Entry, ParsedFeed, Subscription } from './Feeds';
import { feedUrl, MAX_URL_LENGTH, webUrl } from './Web';
import type { UrlResolver } from './Web';
import { normalizeText } from './Xml';

const MAX_CACHED_ENTRIES = 600;
const MAX_UNSTARRED_PER_SOURCE = 80;
const MAX_STARS = 240;
const MAX_ERROR = 180;

export interface Source extends Subscription {
  refreshed: number;
  error: string;
}

export interface Article extends Entry {
  source: string;
  received: number;
  read: boolean;
  star: boolean;
}

export interface ReaderState {
  version: number;
  sources: Source[];
  articles: Article[];
}

export interface ImportResult {
  state: ReaderState;
  added: number;
  skipped: number;
}

export enum ReadingFilter {
  All,
  Unread,
  Starred
}

export function emptyLibrary(): ReaderState {
  return { version: 1, sources: [], articles: [] };
}

export function addSubscriptions(state: ReaderState, subscriptions: Subscription[]): ImportResult {
  const sources = state.sources.slice();
  const known = new Set<string>(sources.map((source: Source): string => source.url));
  let added = 0;
  let skipped = 0;
  for (const subscription of subscriptions) {
    if (known.has(subscription.url) || sources.length >= MAX_SOURCES) {
      skipped++;
      continue;
    }
    sources.push({ url: subscription.url, title: normalizeText(subscription.title || subscription.url, MAX_TITLE),
      refreshed: 0, error: '' });
    known.add(subscription.url);
    added++;
  }
  return { state: { version: 1, sources: sources, articles: state.articles }, added: added, skipped: skipped };
}

export function removeSubscription(state: ReaderState, url: string): ReaderState {
  return { version: 1, sources: state.sources.filter((source: Source): boolean => source.url !== url),
    articles: state.articles.filter((article: Article): boolean => article.source !== url) };
}

function timestamp(article: Article): number { return article.published || article.received; }

function articleOrder(a: Article, b: Article): number { return timestamp(b) - timestamp(a); }

function boundedCache(articles: Article[]): Article[] {
  const sorted = articles.sort(articleOrder);
  const stars = sorted.filter((article: Article): boolean => article.star);
  const counts = new Map<string, number>();
  const limit = MAX_CACHED_ENTRIES - stars.length;
  const recent: Article[] = [];
  for (const article of sorted) {
    if (recent.length >= limit) { break; }
    if (article.star) { continue; }
    const existing = counts.get(article.source) ?? 0;
    if (existing >= MAX_UNSTARRED_PER_SOURCE) { continue; }
    counts.set(article.source, existing + 1);
    recent.push(article);
  }
  return stars.concat(recent).sort(articleOrder);
}

export function mergeRefresh(state: ReaderState, url: string, parsed: ParsedFeed, time: number): ReaderState {
  if (!state.sources.some((source: Source): boolean => source.url === url)) { return state; }
  const own = new Map<string, Article>();
  const other: Article[] = [];
  for (const article of state.articles) {
    if (article.source === url) { own.set(article.key, article); } else { other.push(article); }
  }
  for (const entry of parsed.entries) {
    const previous = own.get(entry.key);
    const next: Article = { source: url, key: entry.key, title: entry.title, link: entry.link || previous?.link || '',
      body: entry.body || previous?.body || '', published: entry.published || previous?.published || 0,
      received: previous?.received ?? time, read: previous?.read ?? false, star: previous?.star ?? false };
    own.set(entry.key, next);
  }
  own.forEach((article: Article): void => { other.push(article); });
  const sources = state.sources.map((source: Source): Source => source.url !== url ? source :
    { url: url, title: parsed.title || source.title, refreshed: time, error: '' });
  return { version: 1, sources: sources, articles: boundedCache(other) };
}

export function refreshError(state: ReaderState, url: string, error: string): ReaderState {
  const sources = state.sources.map((source: Source): Source => source.url !== url ? source :
    { url: url, title: source.title, refreshed: source.refreshed, error: normalizeText(error, MAX_ERROR) });
  return { version: 1, sources: sources, articles: state.articles };
}

export function updateFlags(state: ReaderState, url: string, key: string, read: boolean, star: boolean): ReaderState {
  const existing = state.articles.find((article: Article): boolean => article.source === url && article.key === key);
  if (!existing || (existing.read === read && existing.star === star)) { return state; }
  if (star && !existing.star && state.articles.filter((article: Article): boolean => article.star).length >= MAX_STARS) {
    throw new Error('Favorites are full. Remove a favorite before adding another.');
  }
  const articles = state.articles.map((article: Article): Article => article !== existing ? article : {
    source: article.source, key: article.key, title: article.title, link: article.link, body: article.body,
    published: article.published, received: article.received, read: read, star: star
  });
  return { version: 1, sources: state.sources, articles: boundedCache(articles) };
}

export function visibleArticles(state: ReaderState, url: string, filter: ReadingFilter): Article[] {
  return state.articles.filter((article: Article): boolean => (!url || article.source === url) &&
    (filter !== ReadingFilter.Unread || !article.read) && (filter !== ReadingFilter.Starred || article.star));
}

function validString(value: string, max: number): boolean {
  return typeof value === 'string' && value.length <= max;
}

function validTime(value: number): boolean { return Number.isSafeInteger(value) && value >= 0 && value <= 8640000000000000; }

/** Reject bad or unsupported snapshots rather than silently overwriting the existing cache. */
export function restoreLibrary(json: string, resolve: UrlResolver): ReaderState {
  const state = JSON.parse(json) as ReaderState;
  if (!state || state.version !== 1 || !Array.isArray(state.sources) || !Array.isArray(state.articles) ||
    state.sources.length > MAX_SOURCES || state.articles.length > MAX_CACHED_ENTRIES) {
    throw new Error('Unsupported or damaged local cache.');
  }
  const urls = new Set<string>();
  const identities = new Map<string, Set<string>>();
  for (const source of state.sources) {
    if (!source || !validString(source.url, MAX_URL_LENGTH) || !source.url ||
      source.url !== feedUrl(source.url, '', resolve) || urls.has(source.url) ||
      !validString(source.title, MAX_TITLE) || !validString(source.error, MAX_ERROR) || !validTime(source.refreshed)) {
      throw new Error('Damaged subscription data.');
    }
    urls.add(source.url);
    identities.set(source.url, new Set<string>());
  }
  let stars = 0;
  for (const article of state.articles) {
    const keys = article ? identities.get(article.source) : undefined;
    if (!article || !keys || !validString(article.key, MAX_ENTRY_KEY) || !article.key || keys.has(article.key) ||
      !validString(article.title, MAX_TITLE) || !validString(article.link, MAX_URL_LENGTH) ||
      (article.link && webUrl(article.link, '', resolve) !== article.link) || !validString(article.body, MAX_BODY) ||
      !validTime(article.received) || !validTime(article.published) || typeof article.read !== 'boolean' ||
      typeof article.star !== 'boolean') {
      throw new Error('Damaged article cache.');
    }
    keys.add(article.key);
    if (article.star) { stars++; }
  }
  if (stars > MAX_STARS) { throw new Error('Damaged favorites cache.'); }
  return state;
}
