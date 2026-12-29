// SPDX-License-Identifier: GPL-3.0-only

import { common } from '@kit.AbilityKit';
import { LengthMetrics } from '@kit.ArkUI';
import { exportOpml, MAX_SOURCES, ParsedFeed, parseOpml, Subscription } from '../core/Feeds';
import { addSubscriptions, Article, emptyLibrary, mergeRefresh, ReaderState, ReadingFilter, refreshError,
  removeSubscription, Source, updateFlags, visibleArticles } from '../core/Library';
import { feedUrl, webUrl } from '../core/Web';
import { fetchFeed, resolveUrl } from '../platform/FeedClient';
import { chooseOpml, LibraryStorage, saveOpml } from '../platform/Storage';

const INK = '#142E2A';
const MUTED = '#425C55';
const SURFACE = '#FFFFFF';
const CANVAS = '#F1F7F3';
const ACCENT = '#234F49';
const SOFT = '#DCEFE5';
const WARNING = '#843423';
const REFRESH_PARALLELISM = 4;

interface RefreshResult {
  url: string;
  feed: ParsedFeed | null;
  error: string;
}

function userMessage(error: Error, fallback: string): string {
  return error && typeof error.message === 'string' && error.message ? error.message : fallback;
}

function displayDate(time: number): string {
  return time > 0 ? new Date(time).toLocaleString() : '';
}

async function refreshOne(source: Source): Promise<RefreshResult> {
  try {
    return { url: source.url, feed: await fetchFeed(source.url), error: '' };
  } catch (error) {
    return { url: source.url, feed: null, error: userMessage(error as Error, 'Could not refresh this source.') };
  }
}

@Entry
@Component
struct Index {
  @State library: ReaderState = emptyLibrary();
  @State section: string = 'articles';
  @State filter: ReadingFilter = ReadingFilter.All;
  @State scope: string = '';
  @State draft: string = '';
  @State busy: boolean = true;
  @State ready: boolean = false;
  @State status: string = 'Loading local library…';
  @State isError: boolean = false;
  @State pendingRemove: string = '';
  @State selected: Article | null = null;
  private storage: LibraryStorage | undefined;
  private context: common.UIAbilityContext | undefined;

  aboutToAppear(): void {
    this.context = this.getUIContext().getHostContext() as common.UIAbilityContext;
    this.loadLibrary();
  }

  onBackPress(): boolean {
    if (this.selected) {
      this.selected = null;
      return true;
    }
    if (this.pendingRemove) {
      this.pendingRemove = '';
      return true;
    }
    if (this.section === 'sources' && this.library.sources.length) {
      this.section = 'articles';
      return true;
    }
    return false;
  }

  private async loadLibrary(): Promise<void> {
    try {
      if (!this.context) { throw new Error('No ability context'); }
      this.storage = new LibraryStorage(this.context);
      this.library = await this.storage.load();
      this.section = this.library.sources.length ? 'articles' : 'sources';
      this.ready = true;
      this.notice(this.library.sources.length ? 'Showing the local library.' : 'Add a feed URL or import subscriptions.');
    } catch (_) {
      this.notice('The local library could not be loaded. Nothing was overwritten. Restart the app to retry.', true);
    } finally {
      this.busy = false;
    }
  }

  private notice(text: string, error: boolean = false): void {
    this.status = text;
    this.isError = error;
  }

  private async write(state: ReaderState): Promise<void> {
    if (state === this.library) { return; }
    try {
      if (!this.storage) { throw new Error('No storage'); }
      await this.storage.save(state);
    } catch (_) {
      throw new Error('Could not save the local library. Check available storage and try again.');
    }
    this.library = state;
  }

  private async run(action: () => Promise<void>, failure: string): Promise<void> {
    if (this.busy || !this.ready) { return; }
    this.busy = true;
    try {
      await action();
    } catch (error) {
      this.notice(userMessage(error as Error, failure), true);
    } finally {
      this.busy = false;
    }
  }

  private sourceFor(url: string): Source | undefined {
    return this.library.sources.find((source: Source): boolean => source.url === url);
  }

  private sourceTitle(url: string): string {
    return this.sourceFor(url)?.title ?? 'All sources';
  }

  private async subscribe(): Promise<void> {
    await this.run(async (): Promise<void> => {
      const url = feedUrl(this.draft, '', resolveUrl);
      if (!url) { throw new Error('Enter a direct HTTP or HTTPS feed URL without credentials.'); }
      if (this.sourceFor(url)) { throw new Error('You already subscribe to this source.'); }
      if (this.library.sources.length >= MAX_SOURCES) { throw new Error(`The source limit is ${MAX_SOURCES}.`); }
      const entry: Subscription = { url: url, title: url };
      await this.write(addSubscriptions(this.library, [entry]).state);
      this.draft = '';
      const source = this.sourceFor(url);
      if (source) { await this.refreshSources([source]); }
    }, 'Could not subscribe.');
  }

  private async refresh(url: string): Promise<void> {
    await this.run(async (): Promise<void> => {
      const sources = this.library.sources.filter((source: Source): boolean => !url || source.url === url);
      if (sources.length) { await this.refreshSources(sources); }
    }, 'Could not refresh sources.');
  }

  private async refreshSources(sources: Source[]): Promise<void> {
    let failed = 0;
    for (let offset = 0; offset < sources.length; offset += REFRESH_PARALLELISM) {
      this.notice(`Refreshing ${offset + 1}–${Math.min(offset + REFRESH_PARALLELISM, sources.length)} of ${sources.length}…`);
      const batch = sources.slice(offset, offset + REFRESH_PARALLELISM);
      const results = await Promise.all(batch.map(refreshOne));
      let next = this.library;
      for (const result of results) {
        if (result.feed) {
          next = mergeRefresh(next, result.url, result.feed, Date.now());
        } else {
          failed++;
          next = refreshError(next, result.url, result.error);
        }
      }
      await this.write(next);
    }
    if (failed === 0) {
      this.notice(`Refreshed ${sources.length === 1 ? '1 source' : `${sources.length} sources`}.`);
    } else if (sources.length === 1) {
      this.notice(`${this.sourceFor(sources[0].url)?.error ?? 'Refresh failed.'} The local cache is unchanged.`, true);
    } else {
      this.notice(`${failed} of ${sources.length} sources failed. Cached articles are still available.`, true);
    }
  }

  private async importSubscriptions(): Promise<void> {
    await this.run(async (): Promise<void> => {
      if (!this.context) { return; }
      const xml = await chooseOpml(this.context);
      if (xml === undefined) { return; }
      const parsed = parseOpml(xml, resolveUrl);
      const imported = addSubscriptions(this.library, parsed.subscriptions);
      if (imported.added) { await this.write(imported.state); }
      this.notice(`Imported ${imported.added}; skipped ${parsed.skipped + imported.skipped}. Tap Refresh to fetch articles.`);
    }, 'Could not import OPML.');
  }

  private async exportSubscriptions(): Promise<void> {
    await this.run(async (): Promise<void> => {
      if (this.context && await saveOpml(this.context, exportOpml(this.library.sources))) {
        this.notice('Subscription list exported. It does not include articles or reading status.');
      }
    }, 'Could not export OPML.');
  }

  private async unsubscribe(url: string): Promise<void> {
    await this.run(async (): Promise<void> => {
      await this.write(removeSubscription(this.library, url));
      if (this.scope === url) { this.scope = ''; }
      this.pendingRemove = '';
      this.notice('Subscription and its cached articles removed.');
    }, 'Could not remove this source.');
  }

  private findArticle(url: string, key: string): Article | undefined {
    return this.library.articles.find((article: Article): boolean => article.source === url && article.key === key);
  }

  private async openArticle(url: string, key: string): Promise<void> {
    if (!this.ready) { return; }
    const article = this.findArticle(url, key);
    if (!article) { return; }
    // Reading the cached copy remains available while refresh is running.
    this.selected = article;
    if (!article.read && !this.busy) { await this.changeFlags(true, article.star); }
  }

  private async changeFlags(read: boolean, star: boolean): Promise<void> {
    const article = this.selected;
    if (!article) { return; }
    await this.run(async (): Promise<void> => {
      await this.write(updateFlags(this.library, article.source, article.key, read, star));
      if (this.selected?.key === article.key && this.selected?.source === article.source) {
        this.selected = this.findArticle(article.source, article.key) ?? null;
      }
      if (!this.selected) { this.notice('Article removed by the cache limit.'); }
    }, 'Could not update reading state.');
  }

  private async openOriginal(raw: string): Promise<void> {
    const link = webUrl(raw, '', resolveUrl);
    if (!link || !this.context) { return; }
    try {
      await this.context.startAbility({ action: 'ohos.want.action.viewData', uri: link,
        entities: ['entity.system.browsable'] });
    } catch (_) {
      this.getUIContext().getPromptAction().showToast({ message: 'Could not open this link in another app.' });
    }
  }

  // Dynamic attributes stay in the owning render closures, not by-value @Builder parameters.
  @Styles
  actionSizing() {
    .constraintSize({ minHeight: 44 })
    .padding({ left: 13, right: 13 })
  }

  @Builder
  private sourceRow(source: Source) {
    Column({ space: 8 }) {
      Text(source.title).fontColor(INK).fontWeight(FontWeight.Medium).fontSize(17).maxLines(2)
        .textOverflow({ overflow: TextOverflow.Ellipsis })
      Text(source.url).fontColor(MUTED).fontSize(13).maxLines(2).textOverflow({ overflow: TextOverflow.Ellipsis })
      Text(source.refreshed ? `Last successful refresh: ${displayDate(source.refreshed)}` : 'Not yet refreshed')
        .fontColor(MUTED).fontSize(12)
      if (source.error) {
        Text(source.error).fontColor(WARNING).fontSize(13)
      }
      if (this.pendingRemove === source.url) {
        Text('Remove this source and all its cached articles, including favorites?').fontColor(WARNING).fontSize(14)
        Row({ space: 8 }) {
          Button('Confirm removal', { type: ButtonType.Capsule }).actionSizing().fontSize(14)
            .fontColor(SURFACE).backgroundColor(ACCENT).enabled(!this.busy)
            .onClick(() => { this.unsubscribe(source.url); })
          Button('Cancel', { type: ButtonType.Capsule }).actionSizing().fontSize(14)
            .fontColor(INK).backgroundColor(SOFT).enabled(!this.busy)
            .onClick(() => { this.pendingRemove = ''; })
        }
      } else {
        Flex({ wrap: FlexWrap.Wrap, space: { main: LengthMetrics.vp(8), cross: LengthMetrics.vp(8) } }) {
          Button('Read', { type: ButtonType.Capsule }).actionSizing().fontSize(14)
            .fontColor(SURFACE).backgroundColor(ACCENT).enabled(this.ready)
            .onClick(() => { this.scope = source.url; this.section = 'articles'; })
          Button('Refresh', { type: ButtonType.Capsule }).actionSizing().fontSize(14)
            .fontColor(INK).backgroundColor(SOFT).enabled(!this.busy)
            .onClick(() => { this.refresh(source.url); })
          Button('Remove', { type: ButtonType.Capsule }).actionSizing().fontSize(14)
            .fontColor(INK).backgroundColor(SOFT).enabled(!this.busy)
            .onClick(() => { this.pendingRemove = source.url; })
        }
      }
    }
    .alignItems(HorizontalAlign.Start)
    .padding(14)
    .width('100%')
    .backgroundColor(SURFACE)
    .borderRadius(16)
  }

  @Builder
  private sourcesPage() {
    List({ space: 10 }) {
      ListItem() {
        Column({ space: 10 }) {
          Text('Subscribe to a feed').fontSize(19).fontWeight(FontWeight.Medium).fontColor(INK)
          TextInput({ placeholder: 'https://example.org/feed.xml', text: this.draft })
            .fontColor(INK).placeholderColor(MUTED).backgroundColor(SURFACE)
            .maxLength(2048).type(InputType.URL).autoCapitalizationMode(AutoCapitalizationMode.NONE)
            .enabled(this.ready && !this.busy).width('100%')
            .onChange((value: string) => { this.draft = value; })
            .onSubmit(() => { this.subscribe(); })
          Flex({ wrap: FlexWrap.Wrap, space: { main: LengthMetrics.vp(8), cross: LengthMetrics.vp(8) } }) {
            Button('Subscribe', { type: ButtonType.Capsule }).actionSizing().fontSize(14)
              .fontColor(SURFACE).backgroundColor(ACCENT).enabled(this.ready && !this.busy)
              .onClick(() => { this.subscribe(); })
            Button('Import OPML', { type: ButtonType.Capsule }).actionSizing().fontSize(14)
              .fontColor(INK).backgroundColor(SOFT).enabled(this.ready && !this.busy)
              .onClick(() => { this.importSubscriptions(); })
            Button('Export OPML', { type: ButtonType.Capsule }).actionSizing().fontSize(14)
              .fontColor(INK).backgroundColor(SOFT).enabled(this.ready && !this.busy && this.library.sources.length > 0)
              .onClick(() => { this.exportSubscriptions(); })
          }
          Text(`${this.library.sources.length} of ${MAX_SOURCES} sources`).fontColor(MUTED).fontSize(13)
        }.alignItems(HorizontalAlign.Start).width('100%').padding({ top: 6, bottom: 5 })
      }
      ForEach(this.library.sources, (source: Source) => {
        ListItem() { this.sourceRow(source) }
      }, (source: Source): string => JSON.stringify([source.url, source.title, source.refreshed, source.error]))
    }.width('100%').layoutWeight(1).padding({ bottom: 10 })
  }

  @Builder
  private articleRow(article: Article) {
    Column({ space: 5 }) {
      Text(`${article.read ? 'Read' : 'Unread'}${article.star ? ' · Favorite' : ''} · ${this.sourceTitle(article.source)}`)
        .fontSize(12).fontColor(MUTED).maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis })
      Text(article.title).fontColor(INK).fontWeight(article.read ? FontWeight.Regular : FontWeight.Bold).fontSize(17)
        .maxLines(3).textOverflow({ overflow: TextOverflow.Ellipsis })
      if (article.body) {
        Text(article.body.slice(0, 260)).fontColor(MUTED).fontSize(14).maxLines(2)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
      }
    }
    .alignItems(HorizontalAlign.Start)
    .width('100%')
    .backgroundColor(SURFACE)
    .borderRadius(16)
    .padding(14)
    .onClick(() => { this.openArticle(article.source, article.key); })
  }

  @Builder
  private articlesPage() {
    Column({ space: 8 }) {
      Row({ space: 8 }) {
        Text(this.sourceTitle(this.scope)).fontSize(19).fontWeight(FontWeight.Medium).fontColor(INK)
          .maxLines(2).textOverflow({ overflow: TextOverflow.Ellipsis }).layoutWeight(1)
        if (this.scope) {
          Button('All sources', { type: ButtonType.Capsule }).actionSizing().fontSize(14)
            .fontColor(INK).backgroundColor(SOFT).onClick(() => { this.scope = ''; })
        }
      }.width('100%')
      Flex({ wrap: FlexWrap.Wrap, space: { main: LengthMetrics.vp(8), cross: LengthMetrics.vp(8) } }) {
        Button('All', { type: ButtonType.Capsule }).actionSizing().fontSize(14)
          .fontColor(this.filter === ReadingFilter.All ? SURFACE : INK)
          .backgroundColor(this.filter === ReadingFilter.All ? ACCENT : SOFT)
          .onClick(() => { this.filter = ReadingFilter.All; })
        Button('Unread', { type: ButtonType.Capsule }).actionSizing().fontSize(14)
          .fontColor(this.filter === ReadingFilter.Unread ? SURFACE : INK)
          .backgroundColor(this.filter === ReadingFilter.Unread ? ACCENT : SOFT)
          .onClick(() => { this.filter = ReadingFilter.Unread; })
        Button('Favorites', { type: ButtonType.Capsule }).actionSizing().fontSize(14)
          .fontColor(this.filter === ReadingFilter.Starred ? SURFACE : INK)
          .backgroundColor(this.filter === ReadingFilter.Starred ? ACCENT : SOFT)
          .onClick(() => { this.filter = ReadingFilter.Starred; })
      }
      if (visibleArticles(this.library, this.scope, this.filter).length === 0) {
        Text(this.library.sources.length ? 'No cached articles match this view.' : 'Add a source to start reading.')
          .fontColor(MUTED).fontSize(16).padding({ top: 16 })
      } else {
        List({ space: 10 }) {
          ForEach(visibleArticles(this.library, this.scope, this.filter), (article: Article) => {
            ListItem() { this.articleRow(article) }
          }, (article: Article): string => JSON.stringify([article.source, article.key, article.title,
            article.read, article.star, article.body.slice(0, 260), this.sourceTitle(article.source)]))
        }.width('100%').layoutWeight(1).padding({ bottom: 10 })
      }
    }.alignItems(HorizontalAlign.Start).width('100%').layoutWeight(1)
  }

  @Builder
  private articlePage() {
    Column({ space: 10 }) {
      Flex({ wrap: FlexWrap.Wrap, space: { main: LengthMetrics.vp(8), cross: LengthMetrics.vp(8) } }) {
        Button('Back', { type: ButtonType.Capsule }).actionSizing().fontSize(14)
          .fontColor(SURFACE).backgroundColor(ACCENT).onClick(() => { this.selected = null; })
        Button(this.selected?.read ? 'Mark unread' : 'Mark read', { type: ButtonType.Capsule }).actionSizing().fontSize(14)
          .fontColor(INK).backgroundColor(SOFT).enabled(!this.busy)
          .onClick(() => {
            const article = this.selected;
            if (article) { this.changeFlags(!article.read, article.star); }
          })
        Button(this.selected?.star ? 'Unfavorite' : 'Favorite', { type: ButtonType.Capsule }).actionSizing().fontSize(14)
          .fontColor(INK).backgroundColor(SOFT).enabled(!this.busy)
          .onClick(() => {
            const article = this.selected;
            if (article) { this.changeFlags(article.read, !article.star); }
          })
      }
      if (this.isError) { Text(this.status).fontColor(WARNING).fontSize(13) }
      Scroll() {
        Column({ space: 13 }) {
          Text(this.sourceTitle(this.selected?.source ?? '')).fontSize(14).fontColor(MUTED)
          Text(this.selected?.title ?? '').fontSize(28).fontColor(INK).fontWeight(FontWeight.Bold)
          Text(this.selected?.published ? `${displayDate(this.selected?.published ?? 0)} · Saved locally` : 'Saved locally')
            .fontSize(13).fontColor(MUTED)
          // Untrusted feed content reaches only native text: no WebView, RichText, remote media, or script engine.
          Text(this.selected?.body || 'No article text was included in the feed.').fontSize(17).fontColor(INK).lineHeight(28)
            .width('100%').copyOption(CopyOptions.LocalDevice)
          if (this.selected?.link) {
            Text(this.selected?.link ?? '').fontSize(13).fontColor(MUTED).maxLines(3).textOverflow({ overflow: TextOverflow.Ellipsis })
              .copyOption(CopyOptions.LocalDevice)
            Button('Open original externally', { type: ButtonType.Capsule }).actionSizing().fontSize(14)
              .fontColor(INK).backgroundColor(SOFT).onClick(() => { this.openOriginal(this.selected?.link ?? ''); })
          }
        }.alignItems(HorizontalAlign.Start).width('100%').padding({ top: 14, bottom: 24 })
      }.layoutWeight(1).width('100%')
    }.alignItems(HorizontalAlign.Start).width('100%').layoutWeight(1)
  }

  build() {
    Column({ space: 9 }) {
      if (this.selected) {
        this.articlePage()
      } else {
        Text('Read You').fontSize(30).fontWeight(FontWeight.Bold).fontColor(INK)
        Text('COMMUNITY PREVIEW  ·  LOCAL READER').fontColor(MUTED).fontSize(12).letterSpacing(1.1)
        Flex({ wrap: FlexWrap.Wrap, space: { main: LengthMetrics.vp(8), cross: LengthMetrics.vp(8) } }) {
          Button('Articles', { type: ButtonType.Capsule }).actionSizing().fontSize(14)
            .fontColor(this.section === 'articles' ? SURFACE : INK)
            .backgroundColor(this.section === 'articles' ? ACCENT : SOFT).enabled(this.ready)
            .onClick(() => { this.section = 'articles'; })
          Button('Sources', { type: ButtonType.Capsule }).actionSizing().fontSize(14)
            .fontColor(this.section === 'sources' ? SURFACE : INK)
            .backgroundColor(this.section === 'sources' ? ACCENT : SOFT).enabled(this.ready)
            .onClick(() => { this.section = 'sources'; })
          Button(this.busy && this.ready ? 'Working…' : 'Refresh all', { type: ButtonType.Capsule })
            .actionSizing().fontSize(14).fontColor(INK).backgroundColor(SOFT)
            .enabled(this.ready && !this.busy && this.library.sources.length > 0).onClick(() => { this.refresh(''); })
        }
        Text(`${this.library.articles.length} cached for offline reading`).fontColor(MUTED).fontSize(13)
        Text(this.status).fontColor(this.isError ? WARNING : MUTED).fontSize(13)
        Divider().color(SOFT)
        if (this.ready && this.section === 'sources') { this.sourcesPage() }
        else if (this.ready) { this.articlesPage() }
      }
    }
    .width('100%')
    .constraintSize({ maxWidth: 760 })
    .height('100%')
    .alignItems(HorizontalAlign.Start)
    .padding({ left: 16, right: 16, top: 16, bottom: 8 })
    .backgroundColor(CANVAS)
  }
}
