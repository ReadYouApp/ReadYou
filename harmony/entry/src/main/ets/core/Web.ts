// SPDX-License-Identifier: GPL-3.0-only

export const MAX_DOCUMENT_BYTES = 2 * 1024 * 1024;
export const MAX_URL_LENGTH = 2048;
export const TRANSFER_TIMEOUT_MS = 15000;
const MAX_REDIRECTS = 4;

/** Platform WHATWG-style URL normalization, with an optional absolute base. */
export type UrlResolver = (input: string, base: string) => string;

export function webUrl(raw: string, base: string, resolve: UrlResolver): string {
  if (/[\x00-\x1f\x7f\\]/.test(raw) || raw.length > MAX_URL_LENGTH) {
    return '';
  }
  const value = raw.trim();
  if (!value || /\s/.test(value)) {
    return '';
  }
  const authority = /^(?:https?:)?\/\/([^/?#]*)/i.exec(value);
  if ((authority && (!authority[1] || authority[1].includes('@'))) ||
      (/^[a-z][a-z0-9+.-]*:/i.test(value) && !/^https?:\/\//i.test(value)) ||
      (!base && !/^https?:\/\//i.test(value))) {
    return '';
  }
  try {
    const canonical = resolve(value, base);
    return canonical.length <= MAX_URL_LENGTH && /^https?:\/\/[^/?#@]+(?:[/?#]|$)/i.test(canonical)
      ? canonical : '';
  } catch (_) {
    return '';
  }
}

export function feedUrl(raw: string, base: string, resolve: UrlResolver): string {
  return webUrl(raw, base, resolve).split('#')[0];
}

export class ByteBudget {
  private bytes: number = 0;

  constructor(private readonly limit: number) {}

  accept(count: number): boolean {
    if (!Number.isSafeInteger(count) || count < 0 || this.bytes + count > this.limit) {
      return false;
    }
    this.bytes += count;
    return true;
  }
}

export interface FeedResponse {
  status: number;
  location: string;
  text: string;
}

export interface FeedDocument {
  url: string;
  text: string;
}

export type FeedTransport = (address: string, timeLeftMs: number, budget: ByteBudget) => Promise<FeedResponse>;

/** The transport must disable auto-redirects and enforce the byte budget as it consumes the body. */
export async function downloadFeed(raw: string, resolve: UrlResolver, fetchOnce: FeedTransport,
  clock: () => number = Date.now): Promise<FeedDocument> {
  let address = feedUrl(raw, '', resolve);
  if (!address) {
    throw new Error('Enter a direct HTTP or HTTPS feed URL without credentials.');
  }
  const deadline = clock() + TRANSFER_TIMEOUT_MS;
  const budget = new ByteBudget(MAX_DOCUMENT_BYTES);
  const visited = new Set<string>();
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const remaining = deadline - clock();
    if (remaining <= 0) {
      throw new Error('Feed request timed out.');
    }
    visited.add(address);
    const response = await fetchOnce(address, remaining, budget);
    if (clock() >= deadline) {
      throw new Error('Feed request timed out.');
    }
    if (response.status === 200) {
      return { url: address, text: response.text };
    }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const target = response.location ? feedUrl(response.location, address, resolve) : '';
      if (!target || (address.startsWith('https:') && !target.startsWith('https:'))) {
        throw new Error('Feed returned an unsafe or invalid redirect.');
      }
      if (hop === MAX_REDIRECTS || visited.has(target)) {
        throw new Error('Too many feed redirects.');
      }
      address = target;
      continue;
    }
    throw new Error(`Feed returned HTTP ${response.status}.`);
  }
  throw new Error('Too many feed redirects.');
}
