// SPDX-License-Identifier: GPL-3.0-only

import { feedUrl, webUrl } from './Web';
import type { UrlResolver } from './Web';
import { escapeXml, markupText, nodeText, normalizeText, readXml, XmlNode } from './Xml';

export const MAX_TITLE = 240;
export const MAX_BODY = 12000;
export const MAX_ENTRY_KEY = 4096;
export const MAX_PARSED_ENTRIES = 240;
export const MAX_SOURCES = 60;

const ATOM_NS = 'http://www.w3.org/2005/Atom';
const RDF_NS = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const RSS1_NS = 'http://purl.org/rss/1.0/';
const CONTENT_NS = 'http://purl.org/rss/1.0/modules/content/';
const DC_NS = 'http://purl.org/dc/elements/1.1/';

export interface Subscription {
  url: string;
  title: string;
}

export interface Entry {
  key: string;
  title: string;
  link: string;
  body: string;
  published: number;
}

export interface ParsedFeed {
  title: string;
  entries: Entry[];
}

function scopedBase(node: XmlNode | undefined, parent: string, resolve: UrlResolver): string {
  const raw = node?.attr('xml:base') ?? '';
  return raw ? webUrl(raw.trim(), parent, resolve) : parent;
}

function atomText(node: XmlNode | undefined, limit: number): string {
  if (!node) { return ''; }
  const type = node.attr('type').toLowerCase();
  let text = '';
  if (type === 'html' || type === 'text/html') { text = markupText(nodeText(node)); }
  else if (type === 'xhtml' || type === 'application/xhtml+xml') { text = nodeText(node, true); }
  else if (!type || type === 'text' || type === 'text/plain') { text = nodeText(node); }
  return normalizeText(text, limit);
}

function rssText(node: XmlNode | undefined, limit: number): string {
  return normalizeText(markupText(nodeText(node, true)), limit);
}

function atomLink(node: XmlNode, base: string, resolve: UrlResolver): string {
  for (const link of node.children) {
    if (!link.is('link', ATOM_NS)) { continue; }
    const rel = link.attr('rel');
    const href = link.attr('href').trim();
    if ((!rel || rel === 'alternate') && href) {
      const address = webUrl(href, scopedBase(link, base, resolve), resolve);
      if (address) { return address; }
    }
  }
  return '';
}

function rssLink(node: XmlNode, namespace: string, base: string, resolve: UrlResolver): string {
  for (const link of node.children) {
    if (!link.is('link', namespace)) { continue; }
    const address = webUrl(nodeText(link).trim(), scopedBase(link, base, resolve), resolve);
    if (address) { return address; }
  }
  const guid = namespace === '' ? node.first('guid') : undefined;
  return guid?.attr('isPermaLink').toLowerCase() === 'false' ? '' : webUrl(nodeText(guid).trim(), '', resolve);
}

function publishedAt(node: XmlNode, atom: boolean, namespace: string): number {
  const date = atom ? node.first('published', ATOM_NS) ?? node.first('updated', ATOM_NS) :
    node.first('pubDate', namespace) ?? node.first('date', DC_NS);
  const raw = nodeText(date).trim();
  const timestamp = raw.length <= 128 ? Date.parse(raw) : NaN;
  return Number.isFinite(timestamp) && timestamp > 0 ? timestamp : 0;
}

function entryKey(rawId: string, link: string, title: string, date: number, body: string): string {
  // Keep supplied identities exact and disjoint from URL/title fallbacks. Ignore an
  // unusually large ID rather than truncate it or conflate it with another item's link.
  if (rawId) { return rawId.length <= MAX_ENTRY_KEY - 3 ? `id:${rawId}` : ''; }
  if (link) { return `url:${link}`; }
  return `fallback:${JSON.stringify([title, date, body.slice(0, 256)])}`;
}

export function parseFeed(xml: string, source: string, resolve: UrlResolver): ParsedFeed {
  const root = readXml(xml);
  const atom = root.is('feed', ATOM_NS);
  const rdf = root.is('RDF', RDF_NS);
  const namespace = atom ? ATOM_NS : (rdf ? RSS1_NS : '');
  const channel = atom ? root : (root.is('rss') || rdf ? root.first('channel', namespace) : undefined);
  if (!channel) { throw new Error('This document is not an RSS or Atom feed.'); }
  const titleNode = channel.first('title', namespace);
  const title = atom ? atomText(titleNode, MAX_TITLE) : rssText(titleNode, MAX_TITLE);
  const rootBase = scopedBase(root, source, resolve);
  const channelBase = atom || rdf ? rootBase : scopedBase(channel, rootBase, resolve);
  const entries: Entry[] = [];
  const seen = new Set<string>();
  for (const item of (rdf ? root : channel).children) {
    if (!item.is(atom ? 'entry' : 'item', namespace)) { continue; }
    const itemBase = scopedBase(item, channelBase, resolve);
    const title = item.first('title', namespace);
    const entryTitle = atom ? atomText(title, MAX_TITLE) : rssText(title, MAX_TITLE);
    const link = atom ? atomLink(item, itemBase, resolve) : rssLink(item, namespace, itemBase, resolve);
    const content = item.first('content', ATOM_NS);
    // Atom src is never downloaded by this reader. Use the inline summary instead.
    const body = atom ? ((content && !content.attr('src') ? atomText(content, MAX_BODY) : '') ||
        atomText(item.first('summary', ATOM_NS), MAX_BODY)) :
      (rssText(item.first('encoded', CONTENT_NS), MAX_BODY) || rssText(item.first('description', namespace), MAX_BODY));
    if (!entryTitle && !link && !body) { continue; }
    const published = publishedAt(item, atom, namespace);
    const rawId = rdf ? item.namespacedAttr('about', RDF_NS) : nodeText(item.first(atom ? 'id' : 'guid', namespace));
    const key = entryKey(rawId.trim(), link, entryTitle, published, body);
    if (!key || seen.has(key)) { continue; }
    seen.add(key);
    entries.push({ key: key, title: entryTitle || 'Untitled article', link: link, body: body, published: published });
    if (entries.length >= MAX_PARSED_ENTRIES) { break; }
  }
  return { title: title, entries: entries };
}

export interface OpmlImport {
  subscriptions: Subscription[];
  skipped: number;
}

function readOutlines(node: XmlNode, output: OpmlImport, seen: Set<string>, resolve: UrlResolver): void {
  for (const child of node.children) {
    if (!child.is('outline')) { continue; }
    const raw = child.attr('xmlUrl');
    if (raw || child.attrs.has('xmlUrl')) {
      const url = feedUrl(raw, '', resolve);
      if (!url || seen.has(url) || output.subscriptions.length >= MAX_SOURCES) {
        output.skipped++;
      } else {
        seen.add(url);
        const title = normalizeText(child.attr('title') || child.attr('text'), MAX_TITLE);
        output.subscriptions.push({ url: url, title: title || url });
      }
    }
    readOutlines(child, output, seen, resolve);
  }
}

export function parseOpml(xml: string, resolve: UrlResolver): OpmlImport {
  const root = readXml(xml);
  const body = root.is('opml') ? root.first('body') : undefined;
  if (!body) { throw new Error('This file is not an OPML subscription list.'); }
  const result: OpmlImport = { subscriptions: [], skipped: 0 };
  readOutlines(body, result, new Set<string>(), resolve);
  return result;
}

export function exportOpml(subscriptions: Subscription[]): string {
  const outlines = subscriptions.map((source: Subscription): string => {
    const title = escapeXml(source.title);
    return `    <outline type="rss" text="${title}" title="${title}" xmlUrl="${escapeXml(source.url)}"/>`;
  });
  return ['<?xml version="1.0" encoding="UTF-8"?>', '<opml version="2.0">',
    '  <head><title>Read You subscriptions</title></head>', '  <body>', ...outlines, '  </body>', '</opml>', ''].join('\n');
}
