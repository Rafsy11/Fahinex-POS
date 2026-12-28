use base64::{engine::general_purpose::STANDARD as BASE64_STD, Engine};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

pub const MAX_THUMBNAIL_BYTES: usize = 64 * 1024;
pub const MAX_BATCH_THUMBNAILS: usize = 48;
const SCOPE_DIR_HEX_LEN: usize = 16;
const IMAGE_HASH_HEX_LEN: usize = 12;

/// Content-addressed local thumbnail cache stored under `<app_data_dir>/thumbs/<sha256_16>/<product_id>_<hash_12>.<ext>`.
/// Enforces strict hash validation, scoped directory isolation, magic-byte sniffing, and a 64 KB cap per file.
#[derive(Clone)]
pub struct ThumbnailStore {
    root_dir: PathBuf,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ThumbnailFormat {
    Webp,
    Jpeg,
    Png,
}

impl ThumbnailFormat {
    pub fn ext(self) -> &'static str {
        match self {
            Self::Webp => "webp",
            Self::Jpeg => "jpg",
            Self::Png => "png",
        }
    }

    pub fn mime(self) -> &'static str {
        match self {
            Self::Webp => "image/webp",
            Self::Jpeg => "image/jpeg",
            Self::Png => "image/png",
        }
    }
}

/// Validates that `hash` is strictly 12 lowercase hexadecimal characters.
pub fn is_valid_image_hash(hash: &str) -> bool {
    hash.len() == IMAGE_HASH_HEX_LEN
        && hash
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Validates a product ID segment used inside thumbnail filenames to prevent path traversal.
pub fn is_safe_product_id(product_id: &str) -> bool {
    let trimmed = product_id.trim();
    !trimmed.is_empty()
        && trimmed.len() <= 80
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Detects the real image format solely from decoded header magic bytes.
pub fn detect_image_format(bytes: &[u8]) -> Option<ThumbnailFormat> {
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some(ThumbnailFormat::Webp);
    }
    if bytes.len() >= 3 && bytes[0] == 0xff && bytes[1] == 0xd8 && bytes[2] == 0xff {
        return Some(ThumbnailFormat::Jpeg);
    }
    if bytes.len() >= 8
        && bytes[0] == 0x89
        && bytes[1] == 0x50
        && bytes[2] == 0x4e
        && bytes[3] == 0x47
        && bytes[4] == 0x0d
        && bytes[5] == 0x0a
        && bytes[6] == 0x1a
        && bytes[7] == 0x0a
    {
        return Some(ThumbnailFormat::Png);
    }
    None
}

/// Hashes `scope_key` into a fixed 16-hex directory name so tenant/outlet identifiers
/// never introduce filesystem path characters or traversal risks.
pub fn hash_scope_dir_name(scope_key: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(scope_key.trim().as_bytes());
    let digest = hasher.finalize();
    let mut out = String::with_capacity(SCOPE_DIR_HEX_LEN);
    for byte in digest.iter().take(SCOPE_DIR_HEX_LEN / 2) {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

impl ThumbnailStore {
    pub fn new(root_dir: PathBuf) -> Self {
        Self { root_dir }
    }

    pub fn root_dir(&self) -> &Path {
        &self.root_dir
    }

    fn scope_dir(&self, scope_key: &str) -> PathBuf {
        self.root_dir.join(hash_scope_dir_name(scope_key))
    }

    fn find_existing_path(&self, scope_key: &str, product_id: &str, hash: &str) -> Option<PathBuf> {
        if !is_safe_product_id(product_id) || !is_valid_image_hash(hash) {
            return None;
        }
        let dir = self.scope_dir(scope_key);
        for ext in ["webp", "jpg", "png"] {
            let candidate = dir.join(format!("{product_id}_{hash}.{ext}"));
            if candidate.is_file() {
                return Some(candidate);
            }
        }
        None
    }

    /// Returns `true` if a validated thumbnail matching `(scope_key, product_id, hash)` exists locally.
    pub fn has_thumbnail(&self, scope_key: &str, product_id: &str, hash: &str) -> bool {
        self.find_existing_path(scope_key, product_id, hash).is_some()
    }

    /// Validates magic bytes + size cap and atomically writes a thumbnail into the scoped cache directory.
    pub fn save_thumbnail(
        &self,
        scope_key: &str,
        product_id: &str,
        hash: &str,
        bytes: &[u8],
    ) -> Result<PathBuf, String> {
        if !is_safe_product_id(product_id) {
            return Err("ID produk thumbnail tidak valid.".to_string());
        }
        if !is_valid_image_hash(hash) {
            return Err("Hash thumbnail tidak valid (harus 12 hex lowercase).".to_string());
        }
        if bytes.is_empty() || bytes.len() > MAX_THUMBNAIL_BYTES {
            return Err(format!(
                "Ukuran thumbnail di luar batas (1..={MAX_THUMBNAIL_BYTES} bytes)."
            ));
        }
        let format = detect_image_format(bytes)
            .ok_or_else(|| "Header magic bytes gambar thumbnail tidak valid.".to_string())?;

        let dir = self.scope_dir(scope_key);
        fs::create_dir_all(&dir).map_err(|err| {
            format!(
                "Gagal membuat direktori thumbnail '{}': {err}",
                dir.display()
            )
        })?;
        restrict_dir_permissions(&dir);

        let final_path = dir.join(format!("{product_id}_{hash}.{}", format.ext()));
        let tmp_path = dir.join(format!(
            "{product_id}_{hash}.{}.tmp-{}",
            format.ext(),
            std::process::id()
        ));

        {
            let mut file = fs::File::create(&tmp_path).map_err(|err| {
                format!("Gagal membuat file sementara thumbnail: {err}")
            })?;
            file.write_all(bytes)
                .and_then(|()| file.sync_all())
                .map_err(|err| {
                    let _ = fs::remove_file(&tmp_path);
                    format!("Gagal menulis bytes thumbnail: {err}")
                })?;
        }
        restrict_file_permissions(&tmp_path);

        fs::rename(&tmp_path, &final_path).map_err(|err| {
            let _ = fs::remove_file(&tmp_path);
            format!("Gagal memublikasikan thumbnail: {err}")
        })?;
        restrict_file_permissions(&final_path);

        Ok(final_path)
    }

    /// Reads up to `MAX_BATCH_THUMBNAILS` requested thumbnails and returns safe `data:<mime>;base64,...` URLs.
    pub fn get_data_urls(
        &self,
        scope_key: &str,
        items: &[(String, String)],
    ) -> Result<HashMap<String, String>, String> {
        let mut out = HashMap::new();
        for (product_id, image_version) in items.iter().take(MAX_BATCH_THUMBNAILS) {
            let pid = product_id.trim();
            let hash = image_version.trim();
            let Some(path) = self.find_existing_path(scope_key, pid, hash) else {
                continue;
            };
            let Ok(bytes) = fs::read(&path) else {
                continue;
            };
            if bytes.is_empty() || bytes.len() > MAX_THUMBNAIL_BYTES {
                continue;
            }
            let Some(format) = detect_image_format(&bytes) else {
                continue;
            };
            let encoded = BASE64_STD.encode(&bytes);
            out.insert(
                pid.to_string(),
                format!("data:{};base64,{encoded}", format.mime()),
            );
        }
        Ok(out)
    }

    /// Removes thumbnail files in `scope_key` that are no longer referenced by `active_pairs`.
    pub fn prune_scope(
        &self,
        scope_key: &str,
        active_pairs: &HashSet<(String, String)>,
    ) -> Result<usize, String> {
        let dir = self.scope_dir(scope_key);
        if !dir.is_dir() {
            return Ok(0);
        }
        let entries = fs::read_dir(&dir)
            .map_err(|err| format!("Gagal membaca direktori thumbnail: {err}"))?;
        let mut removed = 0usize;
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
                continue;
            };
            let keep = stem
                .rsplit_once('_')
                .is_some_and(|(pid, hash)| active_pairs.contains(&(pid.to_string(), hash.to_string())));
            if !keep && fs::remove_file(&path).is_ok() {
                removed += 1;
            }
        }
        Ok(removed)
    }

    /// Deletes all cached thumbnails across every scope (invoked on logout).
    pub fn clear_all(&self) -> Result<(), String> {
        if !self.root_dir.exists() {
            return Ok(());
        }
        fs::remove_dir_all(&self.root_dir).map_err(|err| {
            format!(
                "Gagal menghapus cache thumbnail '{}': {err}",
                self.root_dir.display()
            )
        })
    }
}

fn restrict_dir_permissions(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o700));
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
}

fn restrict_file_permissions(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    const MIN_WEBP: &[u8] = b"RIFF\x1a\x00\x00\x00WEBPVP8 \x0e\x00\x00\x00";
    const MIN_PNG: &[u8] = &[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00];
    const MIN_JPEG: &[u8] = &[0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10];

    fn temp_thumbs_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        std::env::temp_dir().join(format!(
            "fahinex-thumbs-{label}-{}-{nanos}",
            std::process::id()
        ))
    }

    #[test]
    fn validates_hash_product_id_and_magic_bytes() {
        assert!(is_valid_image_hash("a1b2c3d4e5f6"));
        assert!(!is_valid_image_hash("A1B2C3D4E5F6"));
        assert!(!is_valid_image_hash("../etc/passw"));
        assert!(!is_valid_image_hash("short"));

        assert!(is_safe_product_id("prod-123_abc"));
        assert!(!is_safe_product_id("../secret"));
        assert!(!is_safe_product_id("a/b"));

        assert_eq!(detect_image_format(MIN_WEBP), Some(ThumbnailFormat::Webp));
        assert_eq!(detect_image_format(MIN_PNG), Some(ThumbnailFormat::Png));
        assert_eq!(detect_image_format(MIN_JPEG), Some(ThumbnailFormat::Jpeg));
        assert_eq!(detect_image_format(b"<svg></svg>"), None);
    }

    #[test]
    fn saves_loads_prunes_and_clears_scoped_thumbnails() {
        let dir = temp_thumbs_dir("lifecycle");
        let store = ThumbnailStore::new(dir.clone());
        let scope = "tenant-1:outlet-1";
        let scope_other = "tenant-2:outlet-1";

        store
            .save_thumbnail(scope, "p1", "0123456789ab", MIN_WEBP)
            .expect("save p1");
        store
            .save_thumbnail(scope, "p2", "abcdef012345", MIN_PNG)
            .expect("save p2");

        assert!(store.has_thumbnail(scope, "p1", "0123456789ab"));
        assert!(!store.has_thumbnail(scope_other, "p1", "0123456789ab"));

        let urls = store
            .get_data_urls(
                scope,
                &[("p1".to_string(), "0123456789ab".to_string())],
            )
            .expect("get urls");
        assert!(urls
            .get("p1")
            .is_some_and(|u| u.starts_with("data:image/webp;base64,")));

        // Oversized and spoofed SVG must fail
        let huge = vec![0x89u8; MAX_THUMBNAIL_BYTES + 1];
        assert!(store.save_thumbnail(scope, "p3", "0123456789ab", &huge).is_err());
        assert!(store
            .save_thumbnail(scope, "p3", "0123456789ab", b"<svg onload=alert(1)>")
            .is_err());

        // Prune removes p2
        let mut active = HashSet::new();
        active.insert(("p1".to_string(), "0123456789ab".to_string()));
        let removed = store.prune_scope(scope, &active).expect("prune");
        assert_eq!(removed, 1);
        assert!(store.has_thumbnail(scope, "p1", "0123456789ab"));
        assert!(!store.has_thumbnail(scope, "p2", "abcdef012345"));

        // Clear all removes directory completely
        store.clear_all().expect("clear_all");
        assert!(!dir.exists());
    }
}
