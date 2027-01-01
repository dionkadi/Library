use crate::api::middleware::extract_bearer_user;
use crate::error::AppError;
use crate::sync::service::{ReadingStatsResponse, SyncPullResponse, SyncPushPayload, SyncPushResult, SyncService};
use axum::{
    extract::{Query, State},
    http::HeaderMap,
    routing::{get, post},
    Json, Router,
};
use serde::Deserialize;
use std::sync::Arc;

pub struct SyncApiState {
    pub sync: Arc<SyncService>,
    pub jwt_secret: String,
}

#[derive(Deserialize)]
struct PullQuery {
    since: Option<i64>,
}

#[derive(Deserialize)]
struct StatsQuery {
    from: i64,
    to: i64,
    tz_offset: Option<String>,
}

pub fn sync_router(state: Arc<SyncApiState>) -> Router {
    Router::new()
        .route("/api/sync/push", post(handle_push))
        .route("/api/sync/pull", get(handle_pull))
        .route("/api/stats/reading", get(handle_stats))
        .with_state(state)
}

async fn handle_push(
    State(st): State<Arc<SyncApiState>>,
    headers: HeaderMap,
    Json(payload): Json<SyncPushPayload>,
) -> Result<Json<SyncPushResult>, AppError> {
    let user = extract_bearer_user(&headers, &st.jwt_secret)?;
    Ok(Json(st.sync.push(&user.user_id, payload).await?))
}

async fn handle_pull(
    State(st): State<Arc<SyncApiState>>,
    headers: HeaderMap,
    Query(q): Query<PullQuery>,
) -> Result<Json<SyncPullResponse>, AppError> {
    let user = extract_bearer_user(&headers, &st.jwt_secret)?;
    Ok(Json(st.sync.pull(&user.user_id, q.since.unwrap_or(0)).await?))
}

async fn handle_stats(
    State(st): State<Arc<SyncApiState>>,
    headers: HeaderMap,
    Query(q): Query<StatsQuery>,
) -> Result<Json<ReadingStatsResponse>, AppError> {
    let user = extract_bearer_user(&headers, &st.jwt_secret)?;
    let tz_offset_minutes = match q.tz_offset.as_deref() {
        None => 0,
        Some(raw) => raw
            .trim()
            .parse::<i32>()
            .map_err(|_| AppError::BadRequest("tz_offset 必须是整数（分钟）".into()))?,
    };
    Ok(Json(
        st.sync
            .reading_stats(&user.user_id, q.from, q.to, tz_offset_minutes)
            .await?,
    ))
}
