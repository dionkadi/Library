use crate::config::ArchiveBackendConfig;
use crate::error::AppError;
use crate::storage::validate_key;
use async_trait::async_trait;
use serde::Deserialize;
use std::path::Path;
use std::process::Output;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Semaphore;

const TRANSFER_TIMEOUT: Duration = Duration::from_secs(30 * 60);
const METADATA_TIMEOUT: Duration = Duration::from_secs(60);
const PRUNE_TIMEOUT: Duration = Duration::from_secs(120);

#[async_trait]
pub trait ArchiveBackend: Send + Sync {
    async fn upload_file(&self, local_path: &Path, remote_path: &str) -> Result<(), AppError>;
    async fn download_file(&self, remote_path: &str, dest_path: &Path) -> Result<(), AppError>;
    async fn stat_file(&self, remote_path: &str) -> Result<Option<u64>, AppError>;
    async fn move_to_trash(
        &self,
        src_remote_path: &str,
        trash_remote_path: &str,
    ) -> Result<(), AppError>;
    async fn prune_older_than(
        &self,
        remote_dir: &str,
        older_than_days: u64,
    ) -> Result<(), AppError>;
}

pub fn remote_book_path(storage_key: &str) -> Result<String, AppError> {
    validate_key(storage_key)?;
    Ok(format!("books/{storage_key}"))
}

pub fn remote_db_path(filename: &str) -> Result<String, AppError> {
    validate_key(filename)?;
    if filename.contains('/') {
        return Err(AppError::BadRequest("invalid archive db filename".into()));
    }
    Ok(format!("db/{filename}"))
}

pub fn remote_trash_path(date_str: &str, storage_key: &str) -> Result<String, AppError> {
    validate_key(date_str)?;
    if date_str.contains('/') {
        return Err(AppError::BadRequest("invalid archive trash date".into()));
    }
    validate_key(storage_key)?;
    Ok(format!("trash/{date_str}/{storage_key}"))
}

#[derive(Debug, Deserialize)]
struct RcloneLsJsonEntry {
    #[serde(rename = "Size")]
    size: i64,
    #[serde(rename = "IsDir")]
    is_dir: bool,
}

pub fn parse_lsjson_stat_size(stdout: &[u8]) -> Result<Option<u64>, AppError> {
    let entry: RcloneLsJsonEntry = serde_json::from_slice(stdout)
        .map_err(|e| AppError::Internal(format!("invalid rclone lsjson output: {e}")))?;
    if entry.is_dir {
        return Ok(None);
    }
    let size = u64::try_from(entry.size)
        .map_err(|_| AppError::Internal(format!("negative rclone file size: {}", entry.size)))?;
    Ok(Some(size))
}

pub fn is_rclone_not_found_exit(code: Option<i32>) -> bool {
    matches!(code, Some(3 | 4))
}

#[derive(Debug, Clone)]
pub struct RcloneArchive {
    binary: String,
    remote: String,
    config_path: String,
    bwlimit: String,
    semaphore: Arc<Semaphore>,
}

impl RcloneArchive {
    pub fn new(
        remote: impl Into<String>,
        config_path: impl Into<String>,
        bwlimit: impl Into<String>,
    ) -> Self {
        let remote = remote.into().trim_end_matches(':').to_string();
        Self {
            binary: "rclone".to_string(),
            remote,
            config_path: config_path.into(),
            bwlimit: bwlimit.into(),
            semaphore: Arc::new(Semaphore::new(1)),
        }
    }

    #[cfg(test)]
    fn with_binary(mut self, binary: impl Into<String>) -> Self {
        self.binary = binary.into();
        self
    }

    fn remote_spec(&self, remote_path: &str) -> Result<String, AppError> {
        validate_key(remote_path)?;
        Ok(format!("{}:{remote_path}", self.remote))
    }

    async fn run_rclone(&self, args: &[&str], timeout: Duration) -> Result<Output, AppError> {
        let _permit = self
            .semaphore
            .acquire()
            .await
            .map_err(|e| AppError::Internal(format!("rclone semaphore closed: {e}")))?;

        let mut cmd = tokio::process::Command::new(&self.binary);
        cmd.kill_on_drop(true);
        cmd.arg("--config")
            .arg(&self.config_path)
            .arg("--retries")
            .arg("3")
            .arg("--low-level-retries")
            .arg("5")
            .args(args);

        tokio::time::timeout(timeout, cmd.output())
            .await
            .map_err(|_| {
                AppError::Internal(format!(
                    "rclone command timed out after {}s",
                    timeout.as_secs()
                ))
            })?
            .map_err(|e| AppError::Internal(format!("failed to execute rclone: {e}")))
    }

    fn check_output(
        &self,
        op: &str,
        output: &Output,
        allow_not_found: bool,
    ) -> Result<bool, AppError> {
        if output.status.success() {
            return Ok(true);
        }
        let code = output.status.code();
        if allow_not_found && is_rclone_not_found_exit(code) {
            return Ok(false);
        }
        let stderr = String::from_utf8_lossy(&output.stderr);
        tracing::error!(
            op,
            exit_code = ?code,
            stderr = %stderr.trim(),
            "rclone command failed"
        );
        Err(AppError::Internal(format!(
            "rclone {op} failed (exit {code:?}): {}",
            stderr.trim()
        )))
    }
}

#[async_trait]
impl ArchiveBackend for RcloneArchive {
    async fn upload_file(&self, local_path: &Path, remote_path: &str) -> Result<(), AppError> {
        let remote_spec = self.remote_spec(remote_path)?;
        let local_str = local_path
            .to_str()
            .ok_or_else(|| AppError::BadRequest("invalid local path encoding".into()))?;
        let mut args = vec!["copyto", local_str, &remote_spec];
        if !self.bwlimit.is_empty() {
            args.push("--bwlimit");
            args.push(&self.bwlimit);
        }
        args.push("--transfers");
        args.push("1");

        let output = self.run_rclone(&args, TRANSFER_TIMEOUT).await?;
        self.check_output("upload_file", &output, false)?;
        Ok(())
    }

    async fn download_file(&self, remote_path: &str, dest_path: &Path) -> Result<(), AppError> {
        let remote_spec = self.remote_spec(remote_path)?;
        if let Some(parent) = dest_path.parent()
            && !parent.as_os_str().is_empty()
        {
            tokio::fs::create_dir_all(parent)
                .await
                .map_err(|e| AppError::Internal(format!("create restore parent dir: {e}")))?;
        }
        let dest_str = dest_path
            .to_str()
            .ok_or_else(|| AppError::BadRequest("invalid destination path encoding".into()))?;
        let mut args = vec!["copyto", &remote_spec, dest_str];
        if !self.bwlimit.is_empty() {
            args.push("--bwlimit");
            args.push(&self.bwlimit);
        }
        args.push("--transfers");
        args.push("1");

        let output = self.run_rclone(&args, TRANSFER_TIMEOUT).await?;
        self.check_output("download_file", &output, false)?;
        Ok(())
    }

    async fn stat_file(&self, remote_path: &str) -> Result<Option<u64>, AppError> {
        let remote_spec = self.remote_spec(remote_path)?;
        let output = self
            .run_rclone(&["lsjson", "--stat", &remote_spec], METADATA_TIMEOUT)
            .await?;
        if !self.check_output("stat_file", &output, true)? {
            return Ok(None);
        }
        parse_lsjson_stat_size(&output.stdout)
    }

    async fn move_to_trash(
        &self,
        src_remote_path: &str,
        trash_remote_path: &str,
    ) -> Result<(), AppError> {
        let src_spec = self.remote_spec(src_remote_path)?;
        let dst_spec = self.remote_spec(trash_remote_path)?;
        let output = self
            .run_rclone(&["moveto", &src_spec, &dst_spec], METADATA_TIMEOUT)
            .await?;
        self.check_output("move_to_trash", &output, true)?;
        Ok(())
    }

    async fn prune_older_than(
        &self,
        remote_dir: &str,
        older_than_days: u64,
    ) -> Result<(), AppError> {
        let dir_spec = self.remote_spec(remote_dir)?;
        let min_age = format!("{older_than_days}d");
        let delete_out = self
            .run_rclone(&["delete", &dir_spec, "--min-age", &min_age], PRUNE_TIMEOUT)
            .await?;
        if !self.check_output("prune_older_than delete", &delete_out, true)? {
            return Ok(());
        }
        let rmdirs_out = self
            .run_rclone(&["rmdirs", &dir_spec, "--leave-root"], PRUNE_TIMEOUT)
            .await?;
        self.check_output("prune_older_than rmdirs", &rmdirs_out, true)?;
        Ok(())
    }
}

pub fn build_archive(cfg: &ArchiveBackendConfig) -> Option<Arc<dyn ArchiveBackend>> {
    match cfg {
        ArchiveBackendConfig::None => None,
        ArchiveBackendConfig::Rclone {
            remote,
            config_path,
            bwlimit,
        } => Some(Arc::new(RcloneArchive::new(
            remote.clone(),
            config_path.clone(),
            bwlimit.clone(),
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_paths_match_existing_gdrive_crypt_layout() {
        assert_eq!(
            remote_book_path("books/ab/abcdef.epub").unwrap(),
            "books/books/ab/abcdef.epub"
        );
        assert_eq!(
            remote_book_path("covers/f1/thumb.webp").unwrap(),
            "books/covers/f1/thumb.webp"
        );
        assert_eq!(
            remote_db_path("library-20270102-033000.db.gz").unwrap(),
            "db/library-20270102-033000.db.gz"
        );
        assert_eq!(
            remote_trash_path("2027-01-02", "books/ab/abcdef.epub").unwrap(),
            "trash/2027-01-02/books/ab/abcdef.epub"
        );
        assert!(remote_book_path("../escape").is_err());
        assert!(remote_db_path("../escape.db.gz").is_err());
        assert!(remote_db_path("sub/escape.db.gz").is_err());
        assert!(remote_trash_path("2027-01-02/extra", "books/ab/a.epub").is_err());
        assert!(remote_trash_path("2027-01-02", "../escape").is_err());
    }

    #[test]
    fn parses_rclone_lsjson_stat_size() {
        let json = br#"{"Path":"a.epub","Name":"a.epub","Size":123456,"IsDir":false}"#;
        assert_eq!(parse_lsjson_stat_size(json).unwrap(), Some(123456));
        let dir_json = br#"{"Path":"books","Name":"books","Size":-1,"IsDir":true}"#;
        assert_eq!(parse_lsjson_stat_size(dir_json).unwrap(), None);
        assert!(parse_lsjson_stat_size(b"not-json").is_err());
        assert!(
            parse_lsjson_stat_size(br#"{"Path":"bad","Name":"bad","Size":-5,"IsDir":false}"#)
                .is_err()
        );
        assert!(is_rclone_not_found_exit(Some(3)));
        assert!(is_rclone_not_found_exit(Some(4)));
        assert!(!is_rclone_not_found_exit(Some(1)));
        assert!(!is_rclone_not_found_exit(None));
    }

    #[test]
    fn build_archive_maps_config_variants() {
        assert!(build_archive(&ArchiveBackendConfig::None).is_none());
        let cfg = ArchiveBackendConfig::Rclone {
            remote: "gdrive-crypt:".into(),
            config_path: "/data/rclone/rclone.conf".into(),
            bwlimit: "10M".into(),
        };
        assert!(build_archive(&cfg).is_some());

        let archive = RcloneArchive::new("gdrive-crypt:", "/tmp/rclone.conf", "10M");
        assert_eq!(
            archive.remote_spec("books/ab/abcdef.epub").unwrap(),
            "gdrive-crypt:books/ab/abcdef.epub"
        );
        assert!(archive.remote_spec("../escape").is_err());
        assert!(archive.remote_spec("/abs/path").is_err());
    }

    #[cfg(unix)]
    fn write_mock_rclone(dir: &Path, script_body: &str) -> std::path::PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let script_path = dir.join("mock-rclone.sh");
        let content = format!("#!/bin/sh\n{script_body}\n");
        std::fs::write(&script_path, content).unwrap();
        let mut perms = std::fs::metadata(&script_path).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&script_path, perms).unwrap();
        script_path
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn rclone_archive_commands_args_and_exit_codes() {
        let tmp = tempfile::tempdir().unwrap();
        let log_file = tmp.path().join("calls.log");
        let local_file = tmp.path().join("book.epub");
        std::fs::write(&local_file, b"epub-data").unwrap();
        let dest_file = tmp.path().join("nested").join("restored.epub");

        let script = write_mock_rclone(
            tmp.path(),
            &format!(
                r#"printf '%s\n' "$*" >> "{log}"
case "$*" in
  *"lsjson --stat gdrive-crypt:books/missing.epub"*)
    exit 4
    ;;
  *"lsjson --stat gdrive-crypt:books/missing-dir"*)
    exit 3
    ;;
  *"lsjson --stat gdrive-crypt:books/error.epub"*)
    echo "boom" >&2
    exit 1
    ;;
  *"lsjson --stat gdrive-crypt:books/present.epub"*)
    echo '{{"Path":"present.epub","Name":"present.epub","Size":4096,"IsDir":false}}'
    exit 0
    ;;
  *"moveto gdrive-crypt:books/missing.epub "*)
    exit 4
    ;;
  *"delete gdrive-crypt:trash --min-age 60d"*)
    exit 3
    ;;
  *)
    exit 0
    ;;
esac"#,
                log = log_file.display()
            ),
        );

        let archive = RcloneArchive::new("gdrive-crypt", "/etc/rclone.conf", "10M")
            .with_binary(script.to_string_lossy().into_owned());

        archive
            .upload_file(&local_file, "books/ab/abcdef.epub")
            .await
            .unwrap();
        archive
            .download_file("books/ab/abcdef.epub", &dest_file)
            .await
            .unwrap();
        assert!(dest_file.parent().unwrap().exists());

        assert_eq!(archive.stat_file("books/missing.epub").await.unwrap(), None);
        assert_eq!(archive.stat_file("books/missing-dir").await.unwrap(), None);
        assert_eq!(
            archive.stat_file("books/present.epub").await.unwrap(),
            Some(4096)
        );
        assert!(archive.stat_file("books/error.epub").await.is_err());

        archive
            .move_to_trash("books/missing.epub", "trash/2027-01-02/books/missing.epub")
            .await
            .unwrap();
        archive
            .move_to_trash("books/present.epub", "trash/2027-01-02/books/present.epub")
            .await
            .unwrap();

        archive.prune_older_than("trash", 60).await.unwrap();
        archive.prune_older_than("db", 30).await.unwrap();

        let calls = std::fs::read_to_string(&log_file).unwrap();
        let lines: Vec<&str> = calls.lines().collect();
        assert!(lines[0].contains(&format!(
            "--config /etc/rclone.conf --retries 3 --low-level-retries 5 copyto {} gdrive-crypt:books/ab/abcdef.epub --bwlimit 10M --transfers 1",
            local_file.display()
        )));
        assert!(lines[1].contains(&format!(
            "--config /etc/rclone.conf --retries 3 --low-level-retries 5 copyto gdrive-crypt:books/ab/abcdef.epub {} --bwlimit 10M --transfers 1",
            dest_file.display()
        )));
        assert!(lines.iter().any(|l| l.contains("delete gdrive-crypt:db --min-age 30d")));
        assert!(lines.iter().any(|l| l.contains("rmdirs gdrive-crypt:db --leave-root")));
        // When delete exited 3 on trash, rmdirs should not run
        assert!(!lines.iter().any(|l| l.contains("rmdirs gdrive-crypt:trash")));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn rclone_archive_serializes_concurrent_invocations() {
        let tmp = tempfile::tempdir().unwrap();
        let lock_dir = tmp.path().join("active.lock");
        let overlap_file = tmp.path().join("overlap.txt");

        let script = write_mock_rclone(
            tmp.path(),
            &format!(
                r#"if ! mkdir "{lock}" 2>/dev/null; then
  echo "overlap" >> "{overlap}"
  exit 1
fi
sleep 0.05
rmdir "{lock}"
echo '{{"Path":"a.epub","Name":"a.epub","Size":1,"IsDir":false}}'
exit 0"#,
                lock = lock_dir.display(),
                overlap = overlap_file.display()
            ),
        );

        let archive = Arc::new(
            RcloneArchive::new("gdrive-crypt", "/etc/rclone.conf", "10M")
                .with_binary(script.to_string_lossy().into_owned()),
        );

        let a1 = archive.clone();
        let a2 = archive.clone();
        let (r1, r2) = tokio::join!(
            a1.stat_file("books/a.epub"),
            a2.stat_file("books/b.epub")
        );
        assert_eq!(r1.unwrap(), Some(1));
        assert_eq!(r2.unwrap(), Some(1));
        assert!(!overlap_file.exists());
    }
}
