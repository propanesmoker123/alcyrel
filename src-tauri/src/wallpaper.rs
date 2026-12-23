//! Copies user-chosen wallpapers into `$APPDATA/wallpapers`, the only folder the asset
//! protocol may serve. They stay there (a small gallery in Settings) until the user deletes them.

use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf, Prefix};
use std::time::{SystemTime, UNIX_EPOCH};

use tauri::{AppHandle, Manager};

pub const ALLOWED: &[&str] = &["mp4", "webm", "mov", "m4v", "gif", "jpg", "jpeg", "png", "webp", "avif"];
const MAX_BYTES: u64 = 512 * 1024 * 1024;

/// Rejects Windows UNC / SMB network paths and device namespaces before touching the filesystem
/// to prevent unintended NTLM/SMB authentication leaks, while allowing local verbatim `\\?\C:\...`.
pub fn is_unc_path(path: &Path) -> bool {
    if let Some(Component::Prefix(prefix)) = path.components().next() {
        if matches!(
            prefix.kind(),
            Prefix::UNC(_, _) | Prefix::VerbatimUNC(_, _) | Prefix::DeviceNS(_)
        ) {
            return true;
        }
        if matches!(prefix.kind(), Prefix::VerbatimDisk(_)) {
            return false;
        }
    }
    let raw = path.to_string_lossy();
    let trimmed = raw.trim_start();
    if let Some(rest) = trimmed.strip_prefix(r"\\?\") {
        let is_local_disk = rest.len() >= 2
            && rest.as_bytes()[0].is_ascii_alphabetic()
            && rest.as_bytes()[1] == b':';
        return !is_local_disk;
    }
    trimmed.starts_with(r"\\") || trimmed.starts_with("//")
}

/// Checks file magic bytes against the claimed wallpaper extension.
pub fn matches_media_signature(ext: &str, header: &[u8]) -> bool {
    match ext {
        "png" => header.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]),
        "jpg" | "jpeg" => header.len() >= 3 && header[0] == 0xFF && header[1] == 0xD8 && header[2] == 0xFF,
        "gif" => header.starts_with(b"GIF87a") || header.starts_with(b"GIF89a"),
        "webp" => header.len() >= 12 && &header[0..4] == b"RIFF" && &header[8..12] == b"WEBP",
        "webm" => header.starts_with(&[0x1A, 0x45, 0xDF, 0xA3]),
        "mp4" | "m4v" | "mov" | "avif" => {
            header.len() >= 12
                && (&header[4..8] == b"ftyp"
                    || &header[4..8] == b"moov"
                    || &header[4..8] == b"mdat"
                    || &header[4..8] == b"wide"
                    || &header[4..8] == b"free")
        }
        _ => false,
    }
}

/// Lower-cased extension if it is an allowed wallpaper type.
pub fn allowed_extension(path: &Path) -> Option<String> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    ALLOWED.contains(&ext.as_str()).then_some(ext)
}

fn wallpaper_dir_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_data_dir().map_err(|e| e.to_string())?.join("wallpapers"))
}

fn import_wallpaper_sync(src: &Path, dir: &Path) -> Result<PathBuf, String> {
    if is_unc_path(src) {
        return Err("Сетевые пути (UNC) не поддерживаются для обоев".into());
    }
    let ext = allowed_extension(src).ok_or("Этот формат не подходит для обоев")?;
    let meta = std::fs::symlink_metadata(src).map_err(|e| format!("Файл недоступен: {e}"))?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err("Это не обычный файл".into());
    }
    if meta.len() > MAX_BYTES {
        return Err("Файл больше 512 МБ".into());
    }
    // Open once and validate magic bytes directly from the handle to avoid TOCTOU double-open.
    let mut file = std::fs::File::open(src).map_err(|e| format!("Файл недоступен: {e}"))?;
    let mut header = [0u8; 32];
    let head_len = file.read(&mut header).map_err(|e| format!("Файл недоступен: {e}"))?;
    if !matches_media_signature(&ext, &header[..head_len]) {
        return Err("Содержимое файла не соответствует формату изображения или видео".into());
    }

    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let stamp = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
    let uid = uuid::Uuid::new_v4().simple().to_string();
    let short_uid = &uid[..8];
    let tmp = dir.join(format!("{uid}.tmp"));
    let dest = dir.join(format!("wallpaper-{stamp}-{short_uid}.{ext}"));
    let mut writer = std::fs::File::create(&tmp).map_err(|e| format!("Не удалось скопировать: {e}"))?;
    if let Err(e) = writer.write_all(&header[..head_len]) {
        drop(writer);
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("Не удалось скопировать: {e}"));
    }
    let remaining_limit = MAX_BYTES.saturating_sub(head_len as u64).saturating_add(1);
    let mut rest = file.take(remaining_limit);
    let copied_rest = match std::io::copy(&mut rest, &mut writer) {
        Ok(n) => n,
        Err(e) => {
            drop(writer);
            let _ = std::fs::remove_file(&tmp);
            return Err(format!("Не удалось скопировать: {e}"));
        }
    };
    drop(writer);
    if (head_len as u64).saturating_add(copied_rest) > MAX_BYTES {
        let _ = std::fs::remove_file(&tmp);
        return Err("Файл больше 512 МБ".into());
    }
    if let Err(e) = std::fs::rename(&tmp, &dest) {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("Не удалось скопировать: {e}"));
    }
    Ok(dest)
}

#[tauri::command]
pub async fn import_wallpaper(app: AppHandle, path: String) -> Result<String, String> {
    let src = PathBuf::from(&path);
    let dir = wallpaper_dir_path(&app)?;
    let dest = tauri::async_runtime::spawn_blocking(move || import_wallpaper_sync(&src, &dir))
        .await
        .map_err(|e| e.to_string())??;
    Ok(dest.to_string_lossy().into_owned())
}

/// A file this module created: `wallpaper-<stamp>.<allowed ext>` directly inside `dir`.
pub fn is_imported(path: &Path, dir: &Path) -> bool {
    path.parent() == Some(dir)
        && path.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.starts_with("wallpaper-"))
        && allowed_extension(path).is_some()
}

fn delete_wallpaper_sync(path: &Path, dir: &Path) -> Result<(), String> {
    let file_name = path.file_name().and_then(|n| n.to_str()).ok_or("Это не сохранённые обои")?;
    if !file_name.starts_with("wallpaper-") || allowed_extension(path).is_none() {
        return Err("Это не сохранённые обои".into());
    }
    let Some(parent) = path.parent() else {
        return Err("Это не сохранённые обои".into());
    };
    let canon_dir = std::fs::canonicalize(dir).map_err(|_| "Это не сохранённые обои".to_string())?;
    let canon_parent = std::fs::canonicalize(parent).map_err(|_| "Это не сохранённые обои".to_string())?;
    if canon_parent != canon_dir {
        return Err("Это не сохранённые обои".into());
    }
    let target = canon_dir.join(file_name);
    let meta = std::fs::symlink_metadata(&target).map_err(|e| format!("Не удалось удалить: {e}"))?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err("Это не сохранённые обои".into());
    }
    std::fs::remove_file(&target).map_err(|e| format!("Не удалось удалить: {e}"))
}

/// Imported wallpapers, newest first.
#[tauri::command]
pub async fn list_wallpapers(app: AppHandle) -> Result<Vec<String>, String> {
    let dir = wallpaper_dir_path(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let mut files: Vec<PathBuf> = std::fs::read_dir(&dir)
            .map_err(|e| e.to_string())?
            .flatten()
            .filter(|e| e.file_type().is_ok_and(|t| t.is_file()))
            .map(|e| e.path())
            .filter(|p| is_imported(p, &dir))
            .collect();
        files.sort();
        files.reverse();
        Ok(files.into_iter().map(|p| p.to_string_lossy().into_owned()).collect())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Deletes one imported wallpaper; anything outside the wallpaper folder is refused.
#[tauri::command]
pub async fn delete_wallpaper(app: AppHandle, path: String) -> Result<(), String> {
    let dir = wallpaper_dir_path(&app)?;
    let p = PathBuf::from(&path);
    tauri::async_runtime::spawn_blocking(move || delete_wallpaper_sync(&p, &dir))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_images_and_videos_case_insensitively() {
        assert_eq!(allowed_extension(Path::new("C:/a/b.MP4")).as_deref(), Some("mp4"));
        assert_eq!(allowed_extension(Path::new("x.webp")).as_deref(), Some("webp"));
    }

    #[test]
    fn only_imported_files_in_the_folder_count() {
        let dir = Path::new("C:/data/wallpapers");
        assert!(is_imported(Path::new("C:/data/wallpapers/wallpaper-1700.mp4"), dir));
        assert!(is_imported(Path::new("C:/data/wallpapers/wallpaper-1700-a1b2c3d4.mp4"), dir));
        assert!(!is_imported(Path::new("C:/data/wallpapers/sub/wallpaper-1.mp4"), dir));
        assert!(!is_imported(Path::new("C:/data/wallpapers/../settings.json"), dir));
        assert!(!is_imported(Path::new("C:/data/wallpapers/other.png"), dir));
        assert!(!is_imported(Path::new("C:/data/wallpapers/wallpaper-1.exe"), dir));
        assert!(!is_imported(Path::new("C:/Windows/wallpaper-1.png"), dir));
    }

    #[test]
    fn rejects_other_files() {
        assert_eq!(allowed_extension(Path::new("evil.exe")), None);
        assert_eq!(allowed_extension(Path::new("noext")), None);
        assert_eq!(allowed_extension(Path::new("song.mp3")), None);
    }

    #[test]
    fn import_generates_unique_names_and_delete_canonicalizes_slashes_and_rejects_outside() {
        let root = std::env::temp_dir().join(format!("nocturne-wp-{}", uuid::Uuid::new_v4().simple()));
        let dir = root.join("wallpapers");
        let src = root.join("src.png");
        let outside = root.join("wallpaper-999.png");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(&src, b"\x89PNG\r\n\x1a\npng-bytes").unwrap();
        std::fs::write(&outside, b"keep-me").unwrap();

        let p1 = import_wallpaper_sync(&src, &dir).unwrap();
        let p2 = import_wallpaper_sync(&src, &dir).unwrap();
        assert_ne!(p1, p2, "rapid imports must not collide");
        assert!(is_imported(&p1, &dir));
        assert!(is_imported(&p2, &dir));
        // No leftover .tmp files.
        let tmps: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .filter(|e| e.path().extension().and_then(|x| x.to_str()) == Some("tmp"))
            .collect();
        assert!(tmps.is_empty());

        // Forward-slash variant of Windows path must still delete successfully.
        let forward_slash = PathBuf::from(p1.to_string_lossy().replace('\\', "/"));
        delete_wallpaper_sync(&forward_slash, &dir).unwrap();
        assert!(!p1.exists());

        // File outside wallpapers dir must be rejected even with matching name.
        assert!(delete_wallpaper_sync(&outside, &dir).is_err());
        assert!(outside.exists());

        // Directory masquerading as a wallpaper must be rejected.
        let fake_dir = dir.join("wallpaper-dir.png");
        std::fs::create_dir(&fake_dir).unwrap();
        assert!(delete_wallpaper_sync(&fake_dir, &dir).is_err());

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn rejects_unc_paths_and_validates_media_signatures() {
        assert!(is_unc_path(Path::new(r"\\evil-host\share\bg.png")));
        assert!(is_unc_path(Path::new("//evil-host/share/bg.mp4")));
        assert!(is_unc_path(Path::new(r"\\?\UNC\evil-host\share\bg.png")));
        assert!(is_unc_path(Path::new(r"\\.\PhysicalDrive0\bg.png")));
        assert!(!is_unc_path(Path::new(r"C:\Users\me\bg.png")));
        assert!(!is_unc_path(Path::new(r"\\?\C:\Users\me\bg.png")));

        let root = std::env::temp_dir().join(format!("nocturne-wp-unc-{}", uuid::Uuid::new_v4().simple()));
        let dir = root.join("wallpapers");
        std::fs::create_dir_all(&root).unwrap();
        assert!(import_wallpaper_sync(Path::new(r"\\evil-host\share\bg.png"), &dir).is_err());

        // Spoofed executable disguised with .png extension must fail inside import_wallpaper_sync
        let spoof = root.join("spoof.png");
        std::fs::write(&spoof, b"MZ\x90\x00exe-spoof").unwrap();
        assert!(import_wallpaper_sync(&spoof, &dir).is_err());

        assert!(matches_media_signature("png", b"\x89PNG\r\n\x1a\nrest"));
        assert!(!matches_media_signature("png", b"MZ\x90\x00exe-spoof"));
        assert!(matches_media_signature("jpg", &[0xFF, 0xD8, 0xFF, 0xE0]));
        assert!(matches_media_signature("gif", b"GIF89a......"));
        assert!(matches_media_signature("webp", b"RIFF1234WEBP"));
        assert!(matches_media_signature("webm", &[0x1A, 0x45, 0xDF, 0xA3, 0x9F]));
        assert!(matches_media_signature("mp4", b"\x00\x00\x00\x18ftypmp42"));
        assert!(matches_media_signature("avif", b"\x00\x00\x00\x1cftypavif"));
        assert!(!matches_media_signature("mp4", b"<html>not video</html>"));
        let _ = std::fs::remove_dir_all(&root);
    }
}
