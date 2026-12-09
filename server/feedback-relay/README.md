# Alcyrel Feedback Relay

Лёгкий релей без сторонних npm-пакетов: принимает отчёты и логи из Alcyrel по `POST /nocturne-feedback` и отправляет их в Telegram от вашего бота, скрывая ваш личный аккаунт и токен.

## Установка на VPS (где уже работает Caddy с HTTPS на 64.188.95.211)

1. Проверьте, что установлен Node.js 18+ (`node -v`). Если нет:
   ```bash
   curl -fsSL https://deb.nodesource.com/setup_22.x | bash - && apt-get install -y nodejs
   ```
2. Скопируйте `server.mjs` и создайте `.env`:
   ```bash
   mkdir -p /opt/nocturne-feedback
   cp server.mjs soundcloud-oauth.mjs /opt/nocturne-feedback/
   cp .env.example /opt/nocturne-feedback/.env
   chmod 600 /opt/nocturne-feedback/.env
   nano /opt/nocturne-feedback/.env   # впишите TELEGRAM_BOT_TOKEN и TELEGRAM_CHAT_ID
   ```
   *(Узнать `TELEGRAM_CHAT_ID` можно у бота `@userinfobot`, затем обязательно напишите `/start` своему созданному боту, иначе Telegram запретит боту писать вам первым.)*
3. Запустите systemd-сервис:
   ```bash
   cp nocturne-feedback.service /etc/systemd/system/nocturne-feedback.service
   systemctl daemon-reload
   systemctl enable --now nocturne-feedback
   curl http://127.0.0.1:8787/health
   ```
4. Пробросьте маршрут в существующем `/etc/caddy/Caddyfile` внутри блока `64.188.95.211` (перед остальными правилами Lyra):
   ```caddyfile
   handle /nocturne-feedback* {
       reverse_proxy 127.0.0.1:8787
   }
   ```
   И перезагрузите Caddy:
   ```bash
   caddy validate --config /etc/caddy/Caddyfile && systemctl reload caddy
   ```

## Вход SoundCloud через браузер

1. Зарегистрируйте Alcyrel в SoundCloud и задайте URI возврата `http://127.0.0.1:8766/soundcloud/callback`. Этот же адрес использует релей при обмене кода. SoundCloud требует Artist Pro у владельца приложения при регистрации. [Документация SoundCloud](https://developers.soundcloud.com/docs/api/register-app)
2. Обновите файлы релея. Задайте `SOUNDCLOUD_CLIENT_ID` и `SOUNDCLOUD_CLIENT_SECRET` в окружении службы и перезапустите её. Client Secret хранится только на сервере. Релей принимает `POST /nocturne-feedback/soundcloud/token` через существующий HTTPS-маршрут Caddy.
3. Задайте `NOCTURNE_SOUNDCLOUD_CLIENT_ID` и `NOCTURNE_SOUNDCLOUD_OAUTH_ENDPOINT` для сборки или запуска Alcyrel. Используйте тот же Client ID и полный HTTPS-адрес маршрута релея с действительным сертификатом.
4. В Alcyrel откройте SoundCloud и нажмите **«Войти через браузер»**. Завершите вход на странице SoundCloud. Браузер вернёт код на `127.0.0.1` и покажет сообщение о возврате в Alcyrel. Локальный обработчик закрывается после ответа, отмены или истечения времени входа. Перед открытием библиотеки Alcyrel проверяет профиль через официальный API. Вход по почте доступен с той же вкладки.

```powershell
$env:NOCTURNE_SOUNDCLOUD_CLIENT_ID = 'registered-client-id'
$env:NOCTURNE_SOUNDCLOUD_OAUTH_ENDPOINT = 'https://relay.example.com/nocturne-feedback/soundcloud/token'
npm run tauri -- build --debug --no-bundle
```

Проверка на настроенной сборке Windows включает вход с сохранённым аккаунтом в браузере, возврат к профилю и лайкам, повторный запуск Alcyrel и выход из аккаунта. При смене Client Secret потребуется заново подключить SoundCloud.
