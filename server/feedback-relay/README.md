# Alcyrel Feedback Relay

Сервис принимает обращения из Alcyrel и доставляет их через Telegram. Публичный адрес и SSH-доступ здесь не задаются. Перед обновлением сверяйте сервер и пользователя с владельцем инфраструктуры.

## Обновление существующей установки

1. Проверьте установленную поддерживаемую версию Node.js, доступность `/usr/bin/node` и целевой каталог `/opt/nocturne-feedback`. У `server.mjs` есть относительный импорт `./soundcloud-oauth.mjs`: модуль должен быть установлен и совместим, даже когда используется только форма обратной связи.
2. Файл `.env` создаёт и обслуживает администратор отдельно. Обновление приложения не должно его заменять. В репозитории не храните реальные значения переменных, журналы или данные пользователей.
3. До замены файлов проверьте путь действующей службы, права доступа и контрольные суммы. Сохраните предыдущие `server.mjs` и `nocturne-feedback.service` в отдельном закрытом каталоге. Не перезаписывайте существующий unit вслепую: учтите локальные правки и drop-in-файлы.
4. Подготовьте новые файлы в отдельной папке, выполните `node --check server.mjs` и `systemd-analyze verify ./nocturne-feedback.service`. Убедитесь, что [EnvironmentFile](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html) указывает на ожидаемый файл. Не выводите значения переменных. На действующей системе для проверки достаточно метаданных:

   ```sh
   systemctl show nocturne-feedback.service --property=FragmentPath,DropInPaths,EnvironmentFiles
   stat -c '%U:%G %a %n' /opt/nocturne-feedback/.env
   test -s /opt/nocturne-feedback/.env
   ```

5. Только после согласования обновите код и unit, перечитайте конфигурацию systemd и перезапустите службу. Проверьте её состояние и локальный маршрут. Здесь указан адрес по умолчанию, не публичный адрес VPS:

   ```sh
   systemctl is-active nocturne-feedback.service
   curl --fail --silent --show-error --max-time 5 http://127.0.0.1:8787/health
   ```

   Ожидается HTTP 200 и `{"ok":true}`. Это не проверяет доставку в Telegram или авторизацию на площадках.
6. Если проверка не пройдена, верните оба предыдущих файла и исходные права, затем повторите `systemctl daemon-reload`, `systemctl restart nocturne-feedback.service` и проверку состояния. Файл настроек, данные в `/var/lib/nocturne-feedback` и конфигурацию прокси не заменяйте.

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
