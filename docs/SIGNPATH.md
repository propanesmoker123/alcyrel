# Настройка бесплатной подписи Windows через SignPath Foundation

Alcyrel использует [`.github/workflows/release.yml`](../.github/workflows/release.yml) для сборки Windows-установщика (NSIS) и `Alcyrel.exe` прямо на GitHub Actions с автоматической подписью через **SignPath Foundation** и генерацией `latest.json` для автообновлений Tauri.

> **Важно:** Пока секреты SignPath не добавлены в GitHub, workflow всё равно работает — он собирает и публикует релиз без шага SignPath. Как только вы добавите секреты, подпись включится автоматически.

## 1. Проверка требований перед заявкой

1. Репозиторий `propanesmoker123/nocturne` должен быть **Public** на GitHub.
2. Лицензия **MIT** уже в [`LICENSE`](../LICENSE).
3. Раздел **Code Signing Policy** с обязательной формулировкой SignPath и политикой приватности уже добавлен в [`README.md`](../README.md#code-signing-policy).
4. На аккаунте GitHub (`propanesmoker123`) должна быть включена **двухфакторная аутентификация (2FA / MFA)**.
5. Запушьте ветку с `.github/workflows/ci.yml`, `.github/workflows/release.yml` и обновлённым `README.md` в `main` до подачи заявки.

## 2. Подача заявки в SignPath Foundation

1. Перейдите на https://signpath.org/open-source и подайте заявку на проект `https://github.com/propanesmoker123/nocturne`.
2. После одобрения создайте аккаунт в SignPath (с включённым MFA), свяжите GitHub-организацию/репозиторий и создайте проект со slug `alcyrel` (или укажите свой slug в переменной `SIGNPATH_PROJECT_SLUG`).
3. В настройках проекта SignPath добавьте **Artifact Configuration** (slug `default` или задайте свой в `SIGNPATH_ARTIFACT_CONFIGURATION_SLUG`) с таким XML:

```xml
<?xml version="1.0" encoding="utf-8"?>
<artifact-configuration xmlns="http://signpath.io/artifact-configuration/v1">
  <zip-file>
    <pe-file path="*.exe" max-matches="unbounded">
      <authenticode-sign />
    </pe-file>
  </zip-file>
</artifact-configuration>
```

Этот конфиг подходит сразу для обоих этапов: подписи `Alcyrel.exe` перед упаковкой в NSIS и подписи итогового установщика `Alcyrel_<версия>_x64-setup.exe`.

## 3. Секреты и переменные в GitHub

Откройте **Settings → Secrets and variables → Actions** в репозитории GitHub:

### Secrets (обязательно для подписи)
- `SIGNPATH_API_TOKEN` — API-токен из SignPath (CI User).
- `SIGNPATH_ORGANIZATION_ID` — UUID организации из SignPath.
- `TAURI_SIGNING_PRIVATE_KEY` — содержимое вашего приватного ключа автообновления из `%USERPROFILE%\.tauri\nocturne.key` (чтобы `latest.json` подписывался уже **после** SignPath).
- `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` — пароль ключа (если задан; если ключ без пароля, секрет можно не добавлять).

### Variables (опционально, если имена в SignPath отличаются от стандартных)
- `SIGNPATH_PROJECT_SLUG` — по умолчанию `alcyrel`.
- `SIGNPATH_SIGNING_POLICY_SLUG` — по умолчанию `release-signing`.
- `SIGNPATH_ARTIFACT_CONFIGURATION_SLUG` — по умолчанию не передаётся (используется конфигурация по умолчанию в проекте SignPath).

## 4. Как протестировать и выпустить релиз

### Пробный прогон (без публикации GitHub Release)
1. В GitHub откройте **Actions → Release Windows (SignPath) → Run workflow**.
2. Выберите `signing_policy`: `test-signing` (тестовый сертификат SignPath, без ручного подтверждения) или `release-signing`, оставьте `publish_release: false`.
3. Скачайте готовый артефакт из Actions и проверьте вкладку **Цифровые подписи** в свойствах файла.

### Боевой релиз
1. Поднимите версию в `package.json`, `src-tauri/tauri.conf.json` и `src-tauri/Cargo.toml` (они должны совпадать!).
2. Закоммитьте и создайте тег:
   ```bash
   git add package.json src-tauri/tauri.conf.json src-tauri/Cargo.toml
   git commit -m "release: 0.3.11"
   git tag v0.3.11
   git push origin main --tags
   ```
3. Если политика `release-signing` требует ручного подтверждения Approver — подтвердите запросы в личном кабинете SignPath (у workflow есть запас 30 минут на подтверждение).
4. Workflow автоматически проверит подписи `Alcyrel.exe` и `Alcyrel_0.3.11_x64-setup.exe`, переподпишет установщик ключом автообновления Tauri, сгенерирует `latest.json` и опубликует GitHub Release.
