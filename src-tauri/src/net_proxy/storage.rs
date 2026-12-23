//! Public switches live in the app directory. The credential slot referenced by that file
//! is never overwritten until an atomic rename has committed the next configuration.
use std::{
    fs,
    io::{ErrorKind, Write},
    path::Path,
};

use serde::{Deserialize, Serialize};

use super::{key, Mode, ProxyConfig, Services, TARGETS};

const FILE: &str = "proxy-config.json";
const LOAD_ERROR: &str = "Не удалось прочитать настройки прокси. Настройте подключение заново.";
const SECRET_ERROR: &str = "Не удалось получить адреса из хранилища Windows. Введите их заново.";
const SAVE_ERROR: &str = "Не удалось сохранить настройки прокси.";
const SAVE_SECRET_ERROR: &str = "Не удалось сохранить адрес прокси в хранилище Windows.";

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Metadata {
    mode: Mode,
    services: Services<bool>,
    has_url: bool,
    overrides: Services<bool>,
    slot_b: bool,
}

fn account(slot_b: bool, key: &str) -> String {
    format!("alcyrel-proxy-{}-{key}", if slot_b { 'b' } else { 'a' })
}

#[cfg(windows)]
fn read_secret(name: &str) -> Option<String> {
    keyring::Entry::new(crate::SECRET_STORE_SERVICE, name)
        .and_then(|entry| entry.get_password())
        .ok()
}

#[cfg(windows)]
fn set_secret(name: &str, value: Option<&str>) -> Result<(), &'static str> {
    let entry =
        keyring::Entry::new(crate::SECRET_STORE_SERVICE, name).map_err(|_| SAVE_SECRET_ERROR)?;
    match value {
        Some(value) => entry.set_password(value).map_err(|_| SAVE_SECRET_ERROR),
        None => match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err(SAVE_SECRET_ERROR),
        },
    }
}

#[cfg(not(windows))]
fn read_secret(_: &str) -> Option<String> {
    None
}

#[cfg(not(windows))]
fn set_secret(_: &str, _: Option<&str>) -> Result<(), &'static str> {
    Err(SAVE_SECRET_ERROR)
}

fn read_file(dir: &Path) -> std::io::Result<Option<Vec<u8>>> {
    match fs::read(dir.join(FILE)) {
        Ok(data) => Ok(Some(data)),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

pub(super) fn load(dir: &Path) -> ProxyConfig {
    let _guard = crate::KEYRING_IO_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    load_with(dir, read_secret)
}

fn load_with(dir: &Path, read: impl Fn(&str) -> Option<String>) -> ProxyConfig {
    let metadata = match read_file(dir) {
        Ok(None) => return ProxyConfig::default(),
        Ok(Some(bytes)) => serde_json::from_slice::<Metadata>(&bytes).ok(),
        Err(_) => None,
    };
    let Some(meta) = metadata else {
        return ProxyConfig {
            mode: Mode::Custom,
            services: Services::from_fn(|_| true),
            load_error: Some(LOAD_ERROR.into()),
            ..Default::default()
        };
    };
    let mut missing = false;
    let mut fetch = |key, present| {
        if present {
            if let Some(value) = read(&account(meta.slot_b, key)).filter(|value| !value.is_empty())
            {
                return value;
            }
            missing = true;
        }
        String::new()
    };
    let mut config = ProxyConfig {
        mode: meta.mode,
        services: meta.services,
        url: fetch("common", meta.has_url),
        overrides: Services::from_fn(|s| fetch(key(s), *meta.overrides.get(s))),
        ..Default::default()
    };
    if missing || config.validate().is_err() {
        // Never silently substitute the common address for a missing override.
        config.url.clear();
        config.overrides = Services::default();
        config.load_error = Some(SECRET_ERROR.into());
    }
    config
}

fn publish(dir: &Path, meta: &Metadata) -> Result<(), &'static str> {
    let data = serde_json::to_vec_pretty(meta).map_err(|_| SAVE_ERROR)?;
    let tmp = dir.join(format!("{FILE}.{}.tmp", uuid::Uuid::new_v4()));
    let mut file = fs::File::create_new(&tmp).map_err(|_| SAVE_ERROR)?;
    let written = file.write_all(&data).and_then(|_| file.sync_all());
    drop(file);
    if written
        .and_then(|_| fs::rename(&tmp, dir.join(FILE)))
        .is_err()
    {
        let _ = fs::remove_file(tmp);
        return Err(SAVE_ERROR);
    }
    Ok(())
}

pub(super) fn save(dir: &Path, config: &ProxyConfig) -> Result<(), &'static str> {
    let _guard = crate::KEYRING_IO_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    save_with(dir, config, set_secret)
}

fn save_with(
    dir: &Path,
    config: &ProxyConfig,
    mut set: impl FnMut(&str, Option<&str>) -> Result<(), &'static str>,
) -> Result<(), &'static str> {
    config.validate()?;
    fs::create_dir_all(dir).map_err(|_| SAVE_ERROR)?;
    let previous = read_file(dir)
        .map_err(|_| SAVE_ERROR)?
        .and_then(|bytes| serde_json::from_slice::<Metadata>(&bytes).ok());
    let slot_b = previous.is_some_and(|meta| !meta.slot_b);
    let meta = Metadata {
        mode: config.mode,
        services: config.services.clone(),
        has_url: !config.url.is_empty(),
        overrides: Services::from_fn(|s| !config.overrides.get(s).is_empty()),
        slot_b,
    };

    let entries = std::iter::once(("common", &config.url))
        .chain(TARGETS.map(|s| (key(s), config.overrides.get(s))));
    let result = (|| {
        for (name, value) in entries {
            if !value.is_empty() {
                set(&account(slot_b, name), Some(value))?;
            } else {
                // A stale, unreferenced credential must not block switching back to system mode.
                let _ = set(&account(slot_b, name), None);
            }
        }
        publish(dir, &meta)
    })();

    // On failure clean only the staged slot. After commit clean only the old slot.
    let unused = if result.is_ok() { !slot_b } else { slot_b };
    for name in std::iter::once("common").chain(TARGETS.map(key)) {
        let _ = set(&account(unused, name), None);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::path::PathBuf;

    #[derive(Default)]
    struct Credentials(HashMap<String, String>);

    impl Credentials {
        fn set(&mut self, account: &str, value: Option<&str>) -> Result<(), &'static str> {
            if let Some(value) = value {
                self.0.insert(account.to_owned(), value.to_owned());
            } else {
                self.0.remove(account);
            }
            Ok(())
        }
    }

    fn location() -> PathBuf {
        std::env::temp_dir().join(format!("alcyrel-proxy-test-{}", uuid::Uuid::new_v4()))
    }

    fn configured() -> ProxyConfig {
        let mut settings = ProxyConfig {
            mode: Mode::Custom,
            url: "socks5://example:private@proxy.example:1080".into(),
            ..Default::default()
        };
        settings.overrides.spotify = "https://secondary.example:3128".into();
        settings
    }

    #[test]
    fn public_metadata_contains_no_addresses_or_credentials() {
        let dir = location();
        let mut store = Credentials::default();
        let mut config = configured();
        save_with(&dir, &config, |k, v| store.set(k, v)).unwrap();
        let raw = fs::read_to_string(dir.join(FILE)).unwrap();
        for secret in [
            "example",
            "private",
            "1080",
            "3128",
            "://",
            "restartRequired",
            "loadError",
        ] {
            assert!(!raw.contains(secret));
        }
        let public: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(public["mode"], "custom");
        assert_eq!(public["hasUrl"], true);
        assert_eq!(public["services"]["vk"], false);
        assert_eq!(public["overrides"]["spotify"], true);
        assert_eq!(public["overrides"]["youtube"], false);
        let loaded = load_with(&dir, |k| store.0.get(k).cloned());
        assert!(loaded.load_error.is_none());
        assert_eq!(loaded.url, config.url);
        assert_eq!(loaded.overrides.spotify, config.overrides.spotify);
        assert_eq!(store.0.len(), 2);

        config.url = "http://changed.example:8080".into();
        config.overrides.spotify.clear();
        save_with(&dir, &config, |k, v| store.set(k, v)).unwrap();
        assert_eq!(store.0.len(), 1);
        assert_eq!(load_with(&dir, |k| store.0.get(k).cloned()).url, config.url);
        save_with(&dir, &ProxyConfig::default(), |k, v| store.set(k, v)).unwrap();
        assert!(store.0.is_empty());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn failed_credential_write_keeps_previous_slot_and_metadata() {
        let dir = location();
        let mut store = Credentials::default();
        let mut config = configured();
        save_with(&dir, &config, |k, v| store.set(k, v)).unwrap();
        let previous = fs::read(dir.join(FILE)).unwrap();
        let old = store.0.clone();
        config.url = "http://changed.example:8000".into();
        let failed = save_with(&dir, &config, |k, v| {
            if v.is_some() && k.ends_with("spotify") {
                return Err(SAVE_SECRET_ERROR);
            }
            store.set(k, v)
        });
        assert_eq!(failed, Err(SAVE_SECRET_ERROR));
        assert_eq!(fs::read(dir.join(FILE)).unwrap(), previous);
        assert_eq!(store.0, old);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn missing_file_defaults_but_missing_credentials_and_broken_metadata_block_routing() {
        let dir = location();
        let fresh = load_with(&dir, |_| panic!("no secrets on first start"));
        assert!(matches!(fresh.mode, Mode::System));
        assert!(fresh.load_error.is_none());
        let config = configured();
        save_with(&dir, &config, |_, _| Ok(())).unwrap();
        let lost = load_with(&dir, |k| k.ends_with("common").then(|| config.url.clone()));
        assert!(matches!(lost.mode, Mode::Custom));
        assert!(!lost.services.vk && lost.services.spotify);
        assert!(lost.url.is_empty() && lost.overrides.spotify.is_empty());
        assert!(lost.load_error.is_some());

        fs::write(dir.join(FILE), "{").unwrap();
        let corrupt = load_with(&dir, |_| panic!("no credentials for corrupt metadata"));
        assert!(matches!(corrupt.mode, Mode::Custom));
        assert!(TARGETS
            .into_iter()
            .all(|target| *corrupt.services.get(target)));
        assert!(corrupt.load_error.is_some());
        fs::remove_dir_all(dir).unwrap();
    }
}
