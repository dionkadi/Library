use crate::error::AppError;
use std::env;

#[derive(Debug, Clone)]
pub enum StorageBackendConfig {
    Local {
        root_dir: String,
        public_base_url: String,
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
pub struct Config {
    pub bind_addr: String,
    pub database_path: String,
    pub jwt_secret: String,
    pub bootstrap_token: Option<String>,
    pub cookie_secure: bool,
    pub max_epub_bytes: u64,
    pub max_pdf_bytes: u64,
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
                    .unwrap_or_else(|_| "http://127.0.0.1:8080".into()),
                hmac_secret: env::var("LOCAL_STORAGE_SECRET").unwrap_or_else(|_| jwt_secret.clone()),
            },
        };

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
            storage,
        })
    }
}
