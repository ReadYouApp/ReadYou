// SPDX-License-Identifier: GPL-3.0-only

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { setImmediate } from 'node:timers/promises';
import { createContext, runInContext } from 'node:vm';
import test from 'node:test';

registerHooks({
  resolve(specifier, context, nextResolve) {
    const inCore = context.parentURL?.includes('/entry/src/main/ets/core/');
    return nextResolve(inCore && specifier.startsWith('./') && !specifier.endsWith('.ts') ? `${specifier}.ts` : specifier, context);
  }
});

const feeds = await import('../entry/src/main/ets/core/Feeds.ts');
const library = await import('../entry/src/main/ets/core/Library.ts');
const web = await import('../entry/src/main/ets/core/Web.ts');
const compiledPage = new URL('../entry/build/default/cache/default/default@CompileArkTS/esmodule/debug/' +
  'entry/src/main/ets/pages/Index.ts', import.meta.url);
const generated = stripTypeScriptTypes(readFileSync(compiledPage, 'utf8').replace(/^import .+;\r?$/gm, ''), { mode: 'transform' });
const SOURCE = 'https://reader.example/feed';
const ARTICLE = { key: 'id:01', title: 'An example', link: 'https://reader.example/story', body: 'Body', published: 0 };

// A small host shim, not an ArkUI emulator. Replays the *same* emitted button
// closures so a builder capturing an initial argument cannot pass by rebuilding.
function createReader(initial = library.emptyLibrary()) {
  class Observed {
    constructor(value) { this.value = value; }
    get() { return this.value; }
    set(value) { this.value = value; }
  }
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const renders = [];
  const buttons = new Map();
  const noop = () => {};
  const component = new Proxy({}, { get: () => noop });
  const constant = new Proxy({}, { get: (_, key) => String(key) });
  let active = -1;
  let createPage;
  let renderingItem = false;
  const Button = {
    createWithLabel(label) { buttons.set(active, { label, enabled: true, click: noop }); },
    enabled(enabled) { buttons.get(active).enabled = enabled; },
    onClick(click) { buttons.get(active).click = click; },
    constraintSize: noop, padding: noop, fontSize: noop, fontColor: noop, backgroundColor: noop, pop: noop
  };
  const ListItem = {
    create(callback) {
      if (renderingItem) { return; }
      renderingItem = true;
      try { callback(active, true); } finally { renderingItem = false; }
    },
    pop: noop
  };
  class ViewPU {
    observeComponentCreation2(callback, kind) {
      const old = active;
      const id = renders.length;
      renders.push({ callback, kind });
      active = id;
      try { callback(id, true); } finally { active = old; }
    }
    ifElseBranchUpdateFunction(_, callback) { callback(); }
    forEachUpdateFunction() {}
    getUIContext() { return { getHostContext: () => ({}) }; }
  }
  const sandbox = createContext({
    ...web, ...library, ...feeds, ViewPU, Button, ListItem, ObservedPropertyObjectPU: Observed,
    ObservedPropertySimplePU: Observed,
    Column: component, Flex: component, Row: component, List: component, Scroll: component, Text: component,
    TextInput: component, Divider: component, If: component, ForEach: component, ViewStackProcessor: component,
    HorizontalAlign: constant, FlexWrap: constant, TextOverflow: constant, CopyOptions: constant, FontWeight: constant,
    ButtonType: constant, InputType: constant, AutoCapitalizationMode: constant,
    LengthMetrics: { vp: Number }, resolveUrl: (raw, base) => new URL(raw, base || undefined).href,
    LibraryStorage: class { async load() { return initial; } async save() {} }, fetchFeed: () => pending,
    registerNamedRoute: callback => { createPage = callback; }
  });
  runInContext(generated, sandbox);
  const page = createPage();
  return {
    page,
    finishRefresh: () => finish({ title: 'Example feed', entries: [ARTICLE] }),
    redrawButtons() {
      renders.forEach(({ callback, kind }, id) => {
        if (kind !== Button) { return; }
        active = id;
        try { callback(id, false); } finally { active = -1; }
      });
    },
    button(label) {
      const button = Array.from(buttons.values()).find(value => value.label === label);
      assert.ok(button, `missing generated button: ${label}`);
      return button;
    }
  };
}

test('generated navigation enables after local load; refresh and OPML export enable after first source', async () => {
  const view = createReader();
  const { page } = view;
  page.initialRender();
  assert.equal(view.button('Articles').enabled, false);
  assert.equal(view.button('Sources').enabled, false);
  page.aboutToAppear();
  await setImmediate();
  view.redrawButtons();
  assert.equal(view.button('Articles').enabled, true);
  assert.equal(view.button('Sources').enabled, true);
  assert.equal(view.button('Refresh all').enabled, false);
  assert.equal(page.section, 'sources');
  page.sourcesPage();
  assert.equal(view.button('Export OPML').enabled, false);
  page.draft = SOURCE;
  view.button('Subscribe').click();
  await setImmediate();
  view.redrawButtons();
  assert.equal(view.button('Working…').enabled, false);
  assert.equal(view.button('Export OPML').enabled, false);
  view.finishRefresh();
  await setImmediate();
  view.redrawButtons();
  assert.equal(page.library.sources.length, 1);
  assert.equal(view.button('Refresh all').enabled, true);
  assert.equal(view.button('Export OPML').enabled, true);
});

test('generated detail buttons replay live selection, labels and callbacks across multiple flag toggles', async () => {
  const state = library.addSubscriptions(library.emptyLibrary(), [{ url: SOURCE, title: 'Example' }]).state;
  const view = createReader(library.mergeRefresh(state, SOURCE, { title: 'Example', entries: [ARTICLE] }, Date.now()));
  const { page } = view;
  page.aboutToAppear();
  await setImmediate();
  await page.openArticle(SOURCE, ARTICLE.key);
  page.articlePage();
  for (const [oldLabel, newLabel, read, star] of [
    ['Favorite', 'Unfavorite', true, true], ['Mark unread', 'Mark read', false, true],
    ['Unfavorite', 'Favorite', false, false], ['Mark read', 'Mark unread', true, false]
  ]) {
    assert.equal(view.button(oldLabel).enabled, true);
    view.button(oldLabel).click();
    view.redrawButtons();
    assert.equal(view.button(oldLabel).enabled, false);
    await setImmediate();
    view.redrawButtons();
    assert.equal(view.button(newLabel).enabled, true);
    assert.equal(page.selected.read, read);
    assert.equal(page.selected.star, star);
  }
});
