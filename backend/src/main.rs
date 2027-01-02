use axum::{
    http::StatusCode,
    middleware,
    routing::get,
    Router,
};
use personal_library::{
    api::{
        auth::{auth_router, AuthApiState},
        library::{library_router, LibraryApiState},
        middleware::{compression_predicate, security_headers_middleware, RateLimiter},
        static_assets::serve_spa,
        storage::local_storage_router,
        sync::{sync_router, SyncApiState},
    },
    auth::service::AuthService,
    config::{ArchiveBackendConfig, Config, StorageBackendConfig},
    db::DbPools,
    jobs::JobRunner,
    library::service::LibraryService,
    storage::{archive::build_archive, build_storage},
    sync::service::SyncService,
};
use std::sync::Arc;
use std::time::Duration;
use tower_http::{compression::CompressionLayer, trace::TraceLayer};
use tracing_subscriber::{layer::SubscriberExt, util::SubscriberInitExt};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .max_blocking_threads(2)
        .enable_all()
        .build()?;

    rt.block_on(async_main())
}

async fn async_main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::registry()
        .with(tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()))
        .with(tracing_subscriber::fmt::layer())
        .init();

    let cfg = Config::from_env()?;
    let pools = DbPools::connect(&cfg.database_path).await?;
    let storage_bundle = build_storage(&cfg.storage, cfg.upload_chunk_bytes)?;
    let archive = build_archive(&cfg.archive);
    let storage_backend_name = match cfg.storage {
        StorageBackendConfig::Local { .. } => "local",
        StorageBackendConfig::R2 { .. } => "r2",
    };
    let archive_backend_name = match cfg.archive {
        ArchiveBackendConfig::None => "none",
        ArchiveBackendConfig::Rclone { .. } => "rclone",
    };

    let jobs = Arc::new(JobRunner::with_archive(
        pools.clone(),
        storage_bundle.storage.clone(),
        storage_bundle.local.clone(),
        archive,
        cfg.backup_interval_hours,
        cfg.cold_evict_after_days,
    ));
    jobs.clone().spawn_background();

    let auth_service = Arc::new(AuthService::new(
        pools.clone(),
        cfg.jwt_secret.clone(),
        cfg.bootstrap_token.clone(),
    ));
    let auth_state = Arc::new(AuthApiState {
        service: auth_service,
        rate_limiter: Arc::new(RateLimiter::new(30, Duration::from_secs(60))),
        refresh_rate_limiter: Arc::new(RateLimiter::new(120, Duration::from_secs(60))),
        cookie_secure: cfg.cookie_secure,
    });

    let library_service = Arc::new(
        LibraryService::new(
            pools.clone(),
            storage_bundle.storage.clone(),
            jobs.clone(),
            cfg.max_epub_bytes,
            cfg.max_pdf_bytes,
        )
        .with_storage_info(
            storage_backend_name,
            archive_backend_name,
            cfg.cold_evict_after_days,
        ),
    );
    let library_state = Arc::new(LibraryApiState {
        library: library_service,
        jwt_secret: cfg.jwt_secret.clone(),
    });

    let sync_state = Arc::new(SyncApiState {
        sync: Arc::new(SyncService::new(pools.clone())),
        jwt_secret: cfg.jwt_secret.clone(),
    });

    let mut app: Router = Router::new()
        .merge(auth_router(auth_state))
        .merge(library_router(library_state))
        .merge(sync_router(sync_state))
        .route("/api/health", get(|| async { (StatusCode::OK, "ok") }));

    if let Some(ref local) = storage_bundle.local {
        app = app.merge(local_storage_router(local.clone()));
    }

    let app = app
        .fallback(serve_spa)
        .layer(middleware::from_fn(security_headers_middleware))
        .layer(CompressionLayer::new().compress_when(compression_predicate()))
        .layer(TraceLayer::new_for_http());

    let listener = tokio::net::TcpListener::bind(&cfg.bind_addr).await?;
    tracing::info!(bind = %cfg.bind_addr, db = %cfg.database_path, "personal-library listening");

    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await?;

    Ok(())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sig) = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            sig.recv().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
    tracing::info!("shutdown signal received");
}
