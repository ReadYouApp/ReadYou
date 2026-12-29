# Read You for HarmonyOS — community preview

An unofficial, native ArkUI local RSS reader alongside the [upstream Android project](https://github.com/ReadYouApp/ReadYou). Its bundle ID is `org.example.readyoupreview`; it is not an official Read You release. It does not change the Android app or read its database.

## Read feeds

1. In **Sources**, enter a direct RSS 2.0, RSS 1.0, or Atom feed URL and choose **Subscribe**. HTTPS is preferred. HTTP feeds can be used but are not encrypted. A failed first fetch leaves the source available to retry.
2. Choose **Refresh** on one source or **Refresh all**. The Sources view shows the last successful refresh and any current error. A failed refresh does not clear cached articles.
3. In **Articles**, switch between **All**, **Unread**, and **Favorites**, or select **Read** on a particular source. Opening an unread article normally marks it read; during a refresh it opens the cached copy without changing flags. The article view has explicit read/unread and favorite controls.
4. Use **Import OPML** or **Export OPML** in Sources to move a subscription list through the system document picker. Import flattens folders, skips invalid or duplicate URLs, and makes no network requests until you refresh. OPML does not carry articles or reading flags.

The reader retains up to 60 sources and 600 articles, including up to 240 favorites. It retains the newest 80 non-favorites per source, subject to the global bound; older non-favorites can be evicted. Removing a subscription also removes its cached articles and favorites after confirmation. Cached text and reading flags are stored in app-private local storage across restarts. Clearing app data or uninstalling removes that library.

## Scope and network behavior

- Only direct, credential-free `https://` or `http://` URLs are accepted. The reader has no account login, sync, feed discovery, background refresh, notifications, full webpage extraction, or Android database import. Feed grouping and images, styles, scripts, enclosures and other embedded media are not displayed or loaded. Some malformed XML and legacy encodings may be rejected.
- Refresh makes a user-initiated request from the device to subscribed URLs. The preview allows LAN feeds; subscribe to or import only sources you trust. Redirect destinations are revalidated, loops and HTTPS downgrades are rejected, and there is a four-redirect / 15-second / 2 MiB limit per feed refresh chain. HTTPS uses the system trust store. Servers receive requests from the device when you refresh.
- Feed content is reduced to native text, with no WebView or script execution. Only a separately validated HTTP(S) article link can be opened, and only on tapping **Open original externally**. The destination app then handles the webpage and its security/privacy behavior.
- OPML input is limited to 2 MiB. Feed and OPML parsing reject DTDs and custom entities and cap XML depth and element count. Feed fields are recognized by namespace URI, not by prefix. A feed-supplied article ID is kept whole (up to 4,093 UTF-16 code units); entries with longer IDs are skipped rather than being merged by link. Importing OPML only stores subscriptions; do not import lists from unknown sources and refresh them blindly.

## Build and test

Install DevEco Studio or the official HarmonyOS command-line tools and SDK for HarmonyOS 6.1.1 / API 24, including Java 17. Set `DEVECO_SDK_HOME` to the command-line tools directory, set `JAVA_HOME` to the Java 17 installation, and put both `bin` directories on `PATH`. From `harmony/`:

```powershell
hvigorw.bat assembleHap --mode module -p product=default -p module=entry@default -p buildMode=debug --no-daemon
```

The checked-in project has no signing material. The CLI produces `entry/build/default/outputs/default/entry-default-unsigned.hap`; use your own DevEco development signing profile to install on a compatible device. Do not commit signing material or generated files.

Run the host tests against the same core TypeScript used by the app, using Node.js 24 (no package install or network):

```text
node --experimental-transform-types --test tests/reader.test.mjs
```

After the debug HAP build, run the host regression tests for generated ArkUI button bindings:

```text
node --experimental-transform-types --test tests/render.test.mjs
```

See [verification notes](VERIFICATION.md) for coverage and the device smoke checklist.

## License and attribution

This port follows the local RSS and OPML workflows of Read You by the upstream authors and contributors. The HarmonyOS implementation and its original synthetic fixtures are distributed under GPL-3.0-only; see the [upstream license](../LICENSE) and [contributors](https://github.com/ReadYouApp/ReadYou/graphs/contributors). The application icon for the preview is new; the upstream Android resources are unchanged.
