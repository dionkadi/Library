use crate::error::AppError;
use std::env;

#[derive(Debug, Clone)]
pub enum StorageBackendConfig {
    Local {
        root_dir: String,
        public_base_url: Option<String>,
        hmac_secret: String,
    },
    R2 {
        endpoint: String,
        bucket: String,
        access_key_id: String,
        secret_access_key: String,
        region: String,
    },
}

#[derive(Debug, Clone)]
pub enum ArchiveBackendConfig {
    None,
    Rclone {
        remote: String,
        config_path: String,
        bwlimit: String,
    },
}

#[derive(Debug, Clone)]
pub struct Config {
    pub bind_addr: String,
    pub database_path: String,
    pub jwt_secret: String,
    pub bootstrap_token: Option<String>,
    pub cookie_secure: bool,
    pub max_epub_bytes: u64,
    pub max_pdf_bytes: u64,
    pub upload_chunk_bytes: u64,
    pub archive: ArchiveBackendConfig,
    pub backup_interval_hours: u64,
    pub cold_evict_after_days: u64,
    pub storage: StorageBackendConfig,
}

impl Config {
    pub fn from_env() -> Result<Self, AppError> {
        let jwt_secret = env::var("JWT_SECRET")
            .map_err(|_| AppError::Internal("JWT_SECRET is required".into()))?;
        if jwt_secret.len() < 32 {
            return Err(AppError::Internal("JWT_SECRET must be at least 32 chars".into()));
        }

        let storage_kind = env::var("STORAGE_BACKEND").unwrap_or_else(|_| "local".into());
        let storage = match storage_kind.as_str() {
            "r2" => StorageBackendConfig::R2 {
                endpoint: env::var("R2_ENDPOINT")
                    .map_err(|_| AppError::Internal("R2_ENDPOINT is required".into()))?,
                bucket: env::var("R2_BUCKET")
                    .map_err(|_| AppError::Internal("R2_BUCKET is required".into()))?,
                access_key_id: env::var("R2_ACCESS_KEY_ID")
                    .map_err(|_| AppError::Internal("R2_ACCESS_KEY_ID is required".into()))?,
                secret_access_key: env::var("R2_SECRET_ACCESS_KEY")
                    .map_err(|_| AppError::Internal("R2_SECRET_ACCESS_KEY is required".into()))?,
                region: env::var("R2_REGION").unwrap_or_else(|_| "auto".into()),
            },
            _ => StorageBackendConfig::Local {
                root_dir: env::var("LOCAL_STORAGE_DIR").unwrap_or_else(|_| "./data/objects".into()),
                public_base_url: env::var("PUBLIC_BASE_URL")
                    .ok()
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty()),
                hmac_secret: env::var("LOCAL_STORAGE_SECRET").unwrap_or_else(|_| jwt_secret.clone()),
            },
        };

        let upload_chunk_bytes = env::var("UPLOAD_CHUNK_BYTES")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .unwrap_or(20 * 1024 * 1024)
            .clamp(1024 * 1024, 90 * 1024 * 1024);

        let archive_kind = env::var("ARCHIVE_BACKEND").unwrap_or_else(|_| "none".into());
        let archive = match archive_kind.as_str() {
            "rclone" => ArchiveBackendConfig::Rclone {
                remote: env::var("ARCHIVE_RCLONE_REMOTE")
                    .unwrap_or_else(|_| "gdrive-crypt".into()),
                config_path: env::var("ARCHIVE_RCLONE_CONFIG")
                    .unwrap_or_else(|_| "/data/rclone/rclone.conf".into()),
                bwlimit: env::var("ARCHIVE_BWLIMIT").unwrap_or_else(|_| "10M".into()),
            },
            _ => ArchiveBackendConfig::None,
        };

        let backup_interval_hours = env::var("BACKUP_INTERVAL_HOURS")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .unwrap_or(24)
            .max(1);

        let cold_evict_after_days = env::var("COLD_EVICT_AFTER_DAYS")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .unwrap_or(14);

        Ok(Self {
            bind_addr: env::var("BIND_ADDR").unwrap_or_else(|_| "0.0.0.0:8080".into()),
            database_path: env::var("DATABASE_PATH").unwrap_or_else(|_| "./data/library.db".into()),
            jwt_secret,
            bootstrap_token: env::var("BOOTSTRAP_TOKEN").ok().filter(|s| !s.is_empty()),
            cookie_secure: env::var("COOKIE_SECURE").unwrap_or_else(|_| "true".into()) == "true",
            max_epub_bytes: env::var("MAX_EPUB_BYTES")
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(200 * 1024 * 1024),
            max_pdf_bytes: env::var("MAX_PDF_BYTES")
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(500 * 1024 * 1024),
            upload_chunk_bytes,
            archive,
            backup_interval_hours,
            cold_evict_after_days,
            storage,
        })
    }
}
