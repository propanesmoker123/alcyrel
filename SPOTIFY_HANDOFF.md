# Spotify experiment in Alcyrel

## What is implemented

Alcyrel displays Spotify’s recommendations, library and search in its own interface. The Spotify Web Player runs in a native WebView2 and handles playback. Alcyrel keeps Spotify tracks in its shared queue and routes their controls to the Web Player.

«Войти во встроенный плеер» opens Spotify’s sign-in form in the embedded player’s persistent profile; «Войти через браузер» launches an installed Chromium-based browser (preferring the user's default Chromium browser and falling back to installed Chrome/Edge) in an ephemeral Alcyrel-owned profile (`src-tauri/src/browser_login.rs`), automatically transfers only Spotify’s validated session cookies over loopback CDP, closes the login browser and cleans up its temporary profile, and brings Alcyrel back to the foreground. With a configured Client ID, the separate library section also offers an optional Web API OAuth flow for saved tracks and playlists.

## Entry points

- `src/spotify/SpotifySignIn.tsx` and `src/spotify/session.ts`: opening the in-app login form and verifying the player’s account.
- `src/spotify/SpotifyBrowserAccount.tsx` and `src-tauri/src/spotify/oauth.rs`: optional OAuth connection for the browser account’s library.
- `src/spotify/SpotifyMiniPlayer.tsx`: bottom player bar shown on non-Spotify routes while Spotify owns playback (when Spotify's own bottom bar is hidden).
- `src/spotify/runtime.ts`, `src/player/commands.ts` and `src/player/bridges.ts`: playback ownership, live now-playing state (`useSpotify`), and shared commands (play/pause/toggle/next/previous/shuffle/repeat/mute/like/seek/volume) wired to the island, Windows SMTC and `navigator.mediaSession`. VK/SC playback takes ownership and pauses Spotify.
- `src-tauri/src/spotify/mod.rs` and `src-tauri/src/spotify/rules.rs`: lazy native child, navigation policy, bounded control validation, commands and diagnostics. Remote Spotify pages receive no Alcyrel IPC capabilities.
- `src-tauri/src/spotify/filter.js`: original bounded ad-state experiment, browser playback controls, account status detection and read-only now-playing metadata/progress extraction. The filter installs only on `https://open.spotify.com`.
- `src/app/service.ts`, `router.ts`, `Sidebar.tsx`, `App.tsx`, `src/pages/Settings.tsx`: service/route/settings wiring. Spotify can open without a VK login.

The main native window now contains more than one webview. Tauri's `get_webview_window("main")` and command argument `WebviewWindow` are unsuitable for it. Native window operations use `get_window("main")`; Spotify commands receive the invoking `Webview` and enforce label `main` in addition to command ACLs.

## Ad-filter limits

Only known state-machine messages from Spotify playback endpoints/dealer sockets are inspected. An ad state can be replaced when its advance chain already contains a subsequent music/episode state. There are no extra future-state requests, media/license rewrites or account-token hooks. Unknown shapes, cycles, missing successors, unrelated requests and binary messages pass through. Disabling the filter preserves normal traffic.

Counters describe inspected messages and substituted states, not verified audible ad removal. An ad at an unsupported boundary can still play. The filter remains experimental until tested against real Free-account playback and an actual ad break. Spotify now-playing metadata, cover art, progress and controls are bridged to Alcyrel's island, Windows SMTC, MediaSession and `SpotifyMiniPlayer` from the web player's MediaSession/DOM (without audio stream waveform extraction or Connect relay).

## Подключение Spotify через системный браузер

Для этой функции нужно приложение в [Spotify Developer Dashboard](https://developer.spotify.com/dashboard). В его настройках включите Web API и добавьте адрес перенаправления `http://127.0.0.1/spotify/callback`. Alcyrel подставляет свободный локальный порт при каждом входе. В режиме разработки владелец приложения должен иметь Premium и разрешить доступ аккаунтам тестировщиков. [Адреса перенаправления](https://developer.spotify.com/documentation/web-api/concepts/redirect_uri) · [Режимы доступа](https://developer.spotify.com/documentation/web-api/concepts/quota-modes)

Укажите публичный Client ID перед сборкой или запуском. Например, для разработки в PowerShell:

```powershell
$env:NOCTURNE_SPOTIFY_CLIENT_ID = '<публичный Client ID>'
npm run tauri dev
```

Нажмите «Подключить медиатеку через браузер» на странице Spotify или в настройках аккаунтов. После подтверждения браузер перенаправляет обратно в приложение через `nocturne://auth/return?service=spotify`, а Alcyrel поднимает главное окно на передний план. В режиме OAuth приложение читает сохранённые треки и плейлисты и открывает их на сайте Spotify. Токен обновления хранится в Windows Credential Manager. Для воспроизведения во встроенном плеере используется его собственная сессия.

Для SoundCloud официальный вход требует зарегистрированного приложения и серверного обмена токенами (`NOCTURNE_SOUNDCLOUD_CLIENT_ID`, `NOCTURNE_SOUNDCLOUD_OAUTH_ENDPOINT`). Для VK ID через системный браузер задайте `NOCTURNE_VK_CLIENT_ID` (при необходимости `NOCTURNE_VK_REDIRECT_URI`, по умолчанию `http://127.0.0.1:8765/vk/callback` или `nocturne://auth/vk/callback`, и `NOCTURNE_VK_SCOPE`); доступ к методам VK Музыки нужно отдельно подтвердить в VK. [Руководство SoundCloud](https://developers.soundcloud.com/docs/api/guide) · [VK ID SDK](https://vkcom.github.io/vkid-web-sdk/docs/) · [Схема VK API](https://github.com/VKCOM/vk-api-schema)

## Running and validation

Development: `npm run tauri dev`. A standalone local test build can be produced with `npm run tauri build -- --debug --no-bundle`; it embeds the built frontend and does not require Vite at runtime. No publishing is involved.

Checks run during implementation:

- `npm test -- --maxWorkers=2`: 70 files, 540 tests passed.
- `npm run typecheck`: passed.
- `npm run build`: passed; existing bundle-size/dynamic-import warnings remain.
- `cargo test --lib --locked` in `src-tauri`: 120 passed, one existing ignored test.
- `cargo run --example spotify_cookie_probe --locked`: offline native fixture confirmed generic parent-domain insertion failed for a subdomain, while the preserved-domain implementation succeeded. Uses a generated test profile and a reserved `.invalid` domain, never an account.
- Native Alcyrel previously reported Widevine support. End-to-end account login and full-track playback still require an interactive check.

The public GPL project [spotify-web-ads-remover](https://github.com/tomer8007/spotify-web-ads-remover) was inspected as protocol research. Its code was not vendored into this MIT repository. The implementation here is an original bounded experiment.
