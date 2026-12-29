// SPDX-License-Identifier: GPL-3.0-only

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';

// Resolve the extensionless imports required by the ArkTS project without copying app logic.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('./') && context.parentURL?.includes('/entry/src/main/ets/core/') && !specifier.endsWith('.ts')) {
      return nextResolve(`${specifier}.ts`, context);
    }
    return nextResolve(specifier, context);
  }
});

const { exportOpml, MAX_BODY, MAX_ENTRY_KEY, MAX_PARSED_ENTRIES, MAX_SOURCES, parseFeed, parseOpml } =
  await import('../entry/src/main/ets/core/Feeds.ts');
const { addSubscriptions, emptyLibrary, mergeRefresh, ReadingFilter, refreshError, removeSubscription, restoreLibrary,
  updateFlags, visibleArticles } = await import('../entry/src/main/ets/core/Library.ts');
const { ByteBudget, downloadFeed, feedUrl, MAX_DOCUMENT_BYTES, TRANSFER_TIMEOUT_MS, webUrl } =
  await import('../entry/src/main/ets/core/Web.ts');
const { markupText, readXml } = await import('../entry/src/main/ets/core/Xml.ts');

const SOURCE = 'https://reader.example/feed.xml';
const resolve = (input, base) => new URL(input, base || undefined).href;
const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const subscribed = (...urls) => addSubscriptions(emptyLibrary(), urls.map(url => ({ url, title: 'Sample' }))).state;
const response = (status, location = '', text = '') => ({ status, location, text });

test('RSS reads CDATA, deduplicates GUIDs, resolves relative links and shows only inert feed text', () => {
  const feed = parseFeed(fixture('sample.rss'), SOURCE, resolve);
  assert.equal(feed.title, 'Garden & weather');
  assert.equal(feed.entries.length, 2);
  assert.equal(feed.entries[0].key, 'id:rain-1');
  assert.equal(feed.entries[0].title, 'Rain forecast 🌦');
  assert.equal(feed.entries[0].link, 'https://reader.example/weather/rain');
  assert.equal(feed.entries[0].body, 'Rain & sun\n\nA useful note.');
  assert.equal(feed.entries[0].published, Date.parse('Tue, 01 Dec 2026 10:00:00 GMT'));
  assert.equal(feed.entries[1].link, '');
  assert.equal(feed.entries[1].published, 0);
});

test('Atom resolves final-feed and scoped base URLs; never loads external content', () => {
  const feed = parseFeed(fixture('sample.atom'), 'https://reader.example/moved/feed', resolve);
  assert.equal(feed.title, 'Walks & trails');
  assert.equal(feed.entries[0].link, 'https://reader.example/moved/walks/articles/boardwalk');
  assert.equal(feed.entries[0].body, 'Boardwalk\n\nOpen after sunrise.');
  assert.equal(feed.entries[0].published, Date.parse('2026-12-02T00:00:00Z'));
  assert.equal(feed.entries[1].link, '');
  assert.equal(feed.entries[1].body, 'Feed summary only');
});

test('RSS 1.0 RDF items are found outside the channel', () => {
  const data = `<r:RDF xmlns:r="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:s="http://purl.org/rss/1.0/">
    <s:channel><s:title>RDF example</s:title></s:channel><s:item r:about="https://reader.example/id1">
    <s:title>Article</s:title><s:link>/post</s:link></s:item></r:RDF>`;
  const parsed = parseFeed(data, SOURCE, resolve);
  assert.equal(parsed.title, 'RDF example');
  assert.equal(parsed.entries[0].link, 'https://reader.example/post');
  assert.equal(parsed.entries[0].key, 'id:https://reader.example/id1');
});

test('prefixed Atom resolves declared namespace URIs and ignores colliding foreign fields', () => {
  const feed = parseFeed(`<a:feed xmlns:a="http://www.w3.org/2005/Atom" xmlns:m="http://search.yahoo.com/mrss/">
    <m:title>Not the feed title</m:title><a:title>Real feed title</a:title>
    <a:entry><title>No namespace</title><m:title>Alternate title</m:title><a:title>Real title</a:title>
    <m:id>wrong-id</m:id><a:id>right-id</a:id><m:link href="/wrong"/><a:link href="/right"/>
    <m:content type="text">Not article content</m:content><a:content type="text">Real content</a:content>
    <a:updated xmlns:a="urn:not-atom">2026-01-01T00:00:00Z</a:updated>
    <a:updated>2026-01-02T00:00:00Z</a:updated></a:entry>
    <entry xmlns="http://www.w3.org/2005/Atom"><title>Default namespace entry</title></entry>
    <m:entry><a:title>Foreign entry</a:title></m:entry></a:feed>`, SOURCE, resolve);
  assert.equal(feed.title, 'Real feed title');
  assert.equal(feed.entries.length, 2);
  assert.deepEqual(feed.entries[0], { key: 'id:right-id', title: 'Real title', link: 'https://reader.example/right',
    body: 'Real content', published: Date.parse('2026-01-02T00:00:00Z') });
  assert.equal(feed.entries[1].title, 'Default namespace entry');
  assert.throws(() => parseFeed('<a:feed xmlns:a="urn:wrong"><a:title>Wrong</a:title></a:feed>', SOURCE, resolve), /not an RSS or Atom/);
});

test('RSS 2.0 takes unqualified fields and selects only known extensions by namespace URI', () => {
  const parsed = parseFeed(`<rss xmlns:a="http://www.w3.org/2005/Atom" xmlns:m="http://search.yahoo.com/mrss/"
    xmlns:c="http://purl.org/rss/1.0/modules/content/" xmlns:d="http://purl.org/dc/elements/1.1/">
    <channel><m:title>Wrong feed</m:title><title>Right feed</title><item><m:title>Wrong item</m:title><title>Right item</title>
    <a:link rel="self" href="/wrong"/><unbound:link>/also-wrong</unbound:link><link>/right</link>
    <m:encoded>Wrong body</m:encoded><c:encoded><![CDATA[<p>Right body</p>]]></c:encoded>
    <m:date>2026-01-01</m:date><d:date>2026-01-02</d:date></item></channel></rss>`, SOURCE, resolve);
  assert.equal(parsed.title, 'Right feed');
  assert.deepEqual(parsed.entries[0], { key: 'url:https://reader.example/right', title: 'Right item',
    link: 'https://reader.example/right', body: 'Right body', published: Date.parse('2026-01-02') });
});

test('XML rejects DTDs, external and unknown entities, invalid scalars and malformed documents', () => {
  const invalid = ['<!DOCTYPE rss SYSTEM "https://reader.example/unused"><rss/>', '<x>&unknown;</x>',
    '<x>&#0;</x>', '<x>&#xD800;</x>', '<x a="1" a="2"/>', '<x a="1"b="2"/>', '<x a="<"/>',
    '<x><y></x>', '<x/><y/>', '<x>bad]]></x>', '<x>\x01</x>', '<x><!-- bad--comment --></x>',
    '<x>' + '<y>'.repeat(50) + '</y>'.repeat(50) + '</x>', '<x>' + '<y/>'.repeat(30001) + '</x>',
    ' '.repeat(MAX_DOCUMENT_BYTES + 1)];
  for (const xml of invalid) assert.throws(() => readXml(xml), Error);
  assert.throws(() => parseFeed('<html>Not a feed</html>', SOURCE, resolve), /not an RSS or Atom/);
  assert.throws(() => parseOpml('<rss/>', resolve), /not an OPML/);
});

test('HTML-like feed markup is stripped as text, including hidden elements and malformed runs', () => {
  assert.equal(markupText('Before <!-- unseen --><b title=">">middle</b><div>after</div>'), 'Before middle\nafter\n');
  assert.equal(markupText('<script>say("<script>");</script><img src="ignored">Visible'), 'Visible');
  assert.equal(markupText('Literal &lt;tag&gt; &nbsp; &#x1F331;'), 'Literal <tag>   🌱');
  assert.equal(markupText('<div title="' + 'x'.repeat(100000) + '>').length, 100013);
  assert.equal(markupText('<script' + ' '.repeat(100000) + 'do not show'), '');
});

test('parsing caps feed entries, identity length and native text without breaking a surrogate pair', () => {
  const item = (n, content) => `<item><guid isPermaLink="false">${'x'.repeat(560)}${n}</guid><title>Post</title><description>${content}</description></item>`;
  const large = item(0, 'a'.repeat(MAX_BODY - 2) + '🌿 trailing') + item(1, 'Other') +
    Array.from({ length: MAX_PARSED_ENTRIES + 10 }, (_, i) => item(i + 2, 'Text')).join('');
  const feed = parseFeed(`<rss><channel>${large}</channel></rss>`, SOURCE, resolve);
  assert.equal(feed.entries.length, MAX_PARSED_ENTRIES);
  assert.equal(feed.entries[0].body, 'a'.repeat(MAX_BODY - 2) + '…');
  assert.notEqual(feed.entries[0].key, feed.entries[1].key);
  assert.equal(feed.entries[0].key, `id:${'x'.repeat(560)}0`);
});

test('same-link items with distinct long IDs persist independently, even when their links change', () => {
  const item = (id, link, title) => `<item><guid isPermaLink="false">${id}</guid><title>${title}</title><link>${link}</link></item>`;
  const a = `${'n'.repeat(MAX_ENTRY_KEY - 4)}A`;
  const b = `${'n'.repeat(MAX_ENTRY_KEY - 4)}B`;
  const overLimit = `${a}C`;
  const rss = (link) => parseFeed(`<rss><channel>${item(a, link, 'One')}${item(b, link, 'Two')}
    ${item(overLimit, '/ignored', 'Oversized ID')}</channel></rss>`, SOURCE, resolve);
  let state = mergeRefresh(subscribed(SOURCE), SOURCE, rss('/shared'), 10);
  assert.deepEqual(state.articles.map(article => article.key), [`id:${a}`, `id:${b}`]);
  state = updateFlags(state, SOURCE, `id:${a}`, true, true);
  state = mergeRefresh(state, SOURCE, rss('/moved'), 11);
  assert.deepEqual(state.articles.map(article => [article.link, article.read, article.star]), [
    ['https://reader.example/moved', true, true], ['https://reader.example/moved', false, false]
  ]);
  assert.deepEqual(restoreLibrary(JSON.stringify(state), resolve), state);
});

test('OPML flattens folders, skips duplicate and unsafe URLs, and round-trips escaped data', () => {
  const parsed = parseOpml(fixture('sample.opml'), resolve);
  assert.equal(parsed.skipped, 3);
  assert.deepEqual(parsed.subscriptions, [
    { url: 'https://reader.example/feed.xml?x=1&y=2', title: 'Plants & "weather"' },
    { url: 'https://reader.example/second.xml', title: 'Second source' }
  ]);
  assert.deepEqual(parseOpml(exportOpml(parsed.subscriptions), resolve).subscriptions, parsed.subscriptions);
  const outlines = Array.from({ length: MAX_SOURCES + 2 }, (_, i) => `<outline xmlUrl="https://reader.example/${i}"/>`);
  const limited = parseOpml(`<opml><body>${outlines.join('')}</body></opml>`, resolve);
  assert.equal(limited.subscriptions.length, MAX_SOURCES);
  assert.equal(limited.skipped, 2);
});

test('URL validation accepts web URLs only and rejects credentials and browser-ambiguous input', () => {
  assert.equal(feedUrl(' HTTPS://READER.EXAMPLE:443/feed.xml#list ', '', resolve), SOURCE);
  assert.equal(webUrl('../post#x', 'https://reader.example/one/two', resolve), 'https://reader.example/post#x');
  for (const address of ['javascript:alert(0)', 'data:text/html,x', 'file:///x', 'intent://x', 'https://user@reader.example',
    'https://@reader.example', 'http:///example.org', 'https:example.org', '//user@reader.example',
    'https://reader.example\\else', 'https://reader.example/space here', 'https://reader.example\n/path',
    'https://reader.example/' + 'x'.repeat(2048)]) {
    assert.equal(webUrl(address, SOURCE, resolve), '', address);
  }
  assert.equal(feedUrl('//reader.example/feed.xml', '', resolve), '');
});

test('redirect transport sees canonical, resolve-against-current URLs and one decreasing deadline and byte budget', async () => {
  const locations = [];
  let clock = 0;
  let budget;
  const doc = await downloadFeed(SOURCE + '#fragment', resolve, async (url, remaining, currentBudget) => {
    locations.push([url, remaining]);
    clock += 200;
    budget ??= currentBudget;
    assert.equal(budget, currentBudget);
    if (locations.length === 1) {
      assert(currentBudget.accept(15));
      return response(302, 'next/feed#item');
    }
    assert(!currentBudget.accept(MAX_DOCUMENT_BYTES - 14));
    assert(currentBudget.accept(MAX_DOCUMENT_BYTES - 15));
    return response(200, '', '<rss/>');
  }, () => clock);
  assert.deepEqual(locations, [[SOURCE, TRANSFER_TIMEOUT_MS], ['https://reader.example/next/feed', TRANSFER_TIMEOUT_MS - 200]]);
  assert.deepEqual(doc, { url: 'https://reader.example/next/feed', text: '<rss/>' });
});

test('unsafe redirects, downgrades, loops and redirect depth stop without fetching the denied target', async () => {
  for (const target of ['file:///one', 'http://reader.example/plain', 'https://x@reader.example/feed', '']) {
    let calls = 0;
    await assert.rejects(downloadFeed(SOURCE, resolve, async () => { calls++; return response(301, target); }), /unsafe/);
    assert.equal(calls, 1);
  }
  await assert.rejects(downloadFeed(SOURCE, resolve, async () => response(308, SOURCE)), /Too many/);
  let hops = 0;
  await assert.rejects(downloadFeed(SOURCE, resolve, async () => response(307, `/hop${++hops}`)), /Too many/);
  assert.equal(hops, 5);
});

test('HTTP failures and deadline fail explicitly; an invalid URL never invokes transport', async () => {
  await assert.rejects(downloadFeed(SOURCE, resolve, async () => response(404)), /HTTP 404/);
  let time = 0;
  await assert.rejects(downloadFeed(SOURCE, resolve, async () => {
    time = TRANSFER_TIMEOUT_MS;
    return response(200, '', 'late');
  }, () => time), /timed out/);
  let calls = 0;
  await assert.rejects(downloadFeed('file:///x', resolve, async () => { calls++; return response(200); }), /feed URL/);
  assert.equal(calls, 0);
  const budget = new ByteBudget(2);
  assert(!budget.accept(-1));
  assert(!budget.accept(0.5));
  assert(budget.accept(2));
  assert(!budget.accept(1));
});

test('refreshed entries keep read/favorite state per source; an offline failure preserves cached articles', () => {
  const second = 'https://reader.example/second.xml';
  const data = parseFeed(fixture('sample.rss'), SOURCE, resolve);
  let state = mergeRefresh(subscribed(SOURCE, second), SOURCE, data, 1000);
  state = mergeRefresh(state, second, data, 1001);
  state = updateFlags(state, SOURCE, data.entries[0].key, true, true);
  state = mergeRefresh(state, SOURCE, { title: 'Renamed source', entries: [data.entries[0]] }, 1200);
  assert.equal(state.sources[0].title, 'Renamed source');
  assert.equal(state.articles.length, 4);
  assert.equal(visibleArticles(state, '', ReadingFilter.Starred).length, 1);
  assert.equal(visibleArticles(state, SOURCE, ReadingFilter.Unread).length, 1);
  assert.equal(visibleArticles(state, second, ReadingFilter.Unread).length, 2);
  const offline = refreshError(state, SOURCE, 'Offline');
  assert.equal(offline.sources[0].refreshed, 1200);
  assert.equal(offline.sources[0].error, 'Offline');
  assert.equal(offline.articles, state.articles);
  assert.deepEqual(restoreLibrary(JSON.stringify(offline), resolve), offline);
  const removed = removeSubscription(offline, SOURCE);
  assert.equal(removed.sources.length, 1);
  assert.equal(removed.articles.length, 2);
});

test('bounded cache evicts stale unstarred entries and retains older favorites', () => {
  const entries = (from, count) => Array.from({ length: count }, (_, i) => ({ key: `id:${from + i}`,
    title: 'Example', link: '', body: 'Local text', published: from + i + 1 }));
  const sources = Array.from({ length: 9 }, (_, i) => `https://reader.example/source-${i}`);
  let state = mergeRefresh(subscribed(...sources), sources[0], { title: 'Feed', entries: entries(0, 10) }, 1000);
  state = updateFlags(state, sources[0], 'id:0', true, true);
  for (const url of sources) state = mergeRefresh(state, url, { title: 'Feed', entries: entries(100, 90) }, 2000);
  assert.equal(state.articles.length, 600);
  assert(visibleArticles(state, sources[0], ReadingFilter.All).length <= 81);
  assert.deepEqual(visibleArticles(state, '', ReadingFilter.Starred).map(a => a.key), ['id:0']);
});

test('corrupt cache never substitutes a partial library; invalid links, stale sources and duplicates are rejected', () => {
  const data = parseFeed(fixture('sample.rss'), SOURCE, resolve);
  const state = mergeRefresh(subscribed(SOURCE), SOURCE, data, 1000);
  assert.throws(() => restoreLibrary('{', resolve));
  assert.throws(() => restoreLibrary(JSON.stringify({ ...state, version: 2 }), resolve), /Unsupported/);
  assert.throws(() => restoreLibrary(JSON.stringify({ ...state, sources: [] }), resolve), /Damaged article/);
  assert.throws(() => restoreLibrary(JSON.stringify({ ...state, articles: [state.articles[0], state.articles[0]] }), resolve), /Damaged article/);
  assert.throws(() => restoreLibrary(JSON.stringify({ ...state,
    articles: [{ ...state.articles[0], link: 'javascript:hide()' }] }), resolve), /Damaged article/);
});
