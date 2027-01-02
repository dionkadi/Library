use crate::api::middleware::extract_bearer_user;
use crate::error::AppError;
use crate::library::service::{
    FileUrlOutcome, LibraryService, StorageStatusResponse, StreamOutcome, UploadInitInput,
};
use axum::{
    extract::{Path, Query, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    routing::{delete, get, post},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use std::sync::Arc;

pub struct LibraryApiState {
    pub library: Arc<LibraryService>,
    pub jwt_secret: String,
}

#[derive(Deserialize)]
struct CompleteReq {
    filename: String,
}

#[derive(Serialize)]
struct CompleteRes {
    book_id: String,
}

#[derive(Deserialize)]
struct SearchParams {
    q: String,
    scope: Option<String>,
}

#[derive(Deserialize)]
struct UpdateBookReq {
    custom_title: Option<String>,
    shelf_status: Option<String>,
    shared_title: Option<String>,
    shared_authors_json: Option<String>,
}

#[derive(Deserialize)]
struct FileAccessQuery {
    poll: Option<u8>,
}

#[derive(Serialize)]
struct RestoringBody {
    status: &'static str,
    retry_after_ms: u64,
}

fn restoring_response(retry_after_ms: u64) -> Response {
    let retry_after_secs = retry_after_ms.div_ceil(1000).max(1);
    (
        StatusCode::ACCEPTED,
        [(header::RETRY_AFTER, retry_after_secs.to_string())],
        Json(RestoringBody {
            status: "restoring",
            retry_after_ms,
        }),
    )
        .into_response()
}

pub fn library_router(state: Arc<LibraryApiState>) -> Router {
    Router::new()
        .route("/api/books/upload-init", post(handle_upload_init))
        .route("/api/books/{file_id}/upload-complete", post(handle_upload_complete))
        .route("/api/books/{book_id}/file-url", get(handle_file_url))
        .route("/api/books/{book_id}/file", get(handle_stream_file))
        .route("/api/books/{book_id}/cover", get(handle_cover))
        .route("/api/books/{book_id}/retry-parse", post(handle_retry_parse))
        .route("/api/books/{book_id}", delete(handle_delete_book).patch(handle_update_book))
        .route("/api/search", get(handle_search))
        .route("/api/admin/storage/status", get(handle_admin_storage_status))
        .route(
            "/api/admin/storage/maintenance",
            post(handle_admin_storage_maintenance),
        )
        .with_state(state)
}

async fn handle_update_book(
    State(st): State<Arc<LibraryApiState>>,
    headers: HeaderMap,
    Path(book_id): Path<String>,
    Json(req): Json<UpdateBookReq>,
) -> Result<StatusCode, AppError> {
    let user = extract_bearer_user(&headers, &st.jwt_secret)?;
    st.library
        .update_book(
            &user.user_id,
            &user.role,
            &book_id,
            req.custom_title,
            req.shelf_status,
            req.shared_title,
            req.shared_authors_json,
        )
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn handle_upload_init(
    State(st): State<Arc<LibraryApiState>>,
    headers: HeaderMap,
    Json(req): Json<UploadInitInput>,
) -> Result<Json<crate::library::service::UploadInitOutput>, AppError> {
    let user = extract_bearer_user(&headers, &st.jwt_secret)?;
    Ok(Json(st.library.upload_init(&user.user_id, req).await?))
}

async fn handle_upload_complete(
    State(st): State<Arc<LibraryApiState>>,
    headers: HeaderMap,
    Path(file_id): Path<String>,
    Json(req): Json<CompleteReq>,
) -> Result<Json<CompleteRes>, AppError> {
    let user = extract_bearer_user(&headers, &st.jwt_secret)?;
    let book_id = st.library.upload_complete(&user.user_id, &file_id, &req.filename).await?;
    Ok(Json(CompleteRes { book_id }))
}

async fn handle_file_url(
    State(st): State<Arc<LibraryApiState>>,
    headers: HeaderMap,
    Path(book_id): Path<String>,
    Query(params): Query<FileAccessQuery>,
) -> Result<Response, AppError> {
    let user = extract_bearer_user(&headers, &st.jwt_secret)?;
    let poll = params.poll.unwrap_or(0) == 1;
    match st.library.get_file_url(&user.user_id, &book_id, poll).await? {
        FileUrlOutcome::Ready(presigned) => Ok((StatusCode::OK, Json(presigned)).into_response()),
        FileUrlOutcome::Restoring { retry_after_ms } => Ok(restoring_response(retry_after_ms)),
    }
}

async fn handle_stream_file(
    State(st): State<Arc<LibraryApiState>>,
    headers: HeaderMap,
    Path(book_id): Path<String>,
    Query(params): Query<FileAccessQuery>,
) -> Result<Response, AppError> {
    let user = extract_bearer_user(&headers, &st.jwt_secret)?;
    let range = headers.get(header::RANGE).and_then(|v| v.to_str().ok());
    let poll = params.poll.unwrap_or(0) == 1;
    let (content_type, streamed) = match st
        .library
        .stream_book_file(&user.user_id, &book_id, range, poll)
        .await?
    {
        StreamOutcome::Ready(ct, obj) => (ct, obj),
        StreamOutcome::Restoring { retry_after_ms } => {
            return Ok(restoring_response(retry_after_ms));
        }
    };

    let mut resp = Response::builder()
        .status(streamed.status)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CACHE_CONTROL, "private, max-age=3600");

    if let Some(len) = streamed.content_length {
        resp = resp.header(header::CONTENT_LENGTH, len.to_string());
    }
    if let Some(cr) = streamed.content_range {
        if let Ok(val) = HeaderValue::from_str(&cr) {
            resp = resp.header(header::CONTENT_RANGE, val);
        }
    }

    resp.body(streamed.body)
        .map_err(|e| AppError::Internal(format!("build stream response: {e}")))
}

async fn handle_cover(
    State(st): State<Arc<LibraryApiState>>,
    headers: HeaderMap,
    Path(book_id): Path<String>,
) -> Result<impl IntoResponse, AppError> {
    let user = extract_bearer_user(&headers, &st.jwt_secret)?;
    let bytes = st.library.get_cover_bytes(&user.user_id, &book_id).await?;
    Ok((
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, "image/webp"),
            (header::CACHE_CONTROL, "private, max-age=31536000, immutable"),
        ],
        bytes,
    ))
}

async fn handle_retry_parse(
    State(st): State<Arc<LibraryApiState>>,
    headers: HeaderMap,
    Path(book_id): Path<String>,
) -> Result<StatusCode, AppError> {
    let user = extract_bearer_user(&headers, &st.jwt_secret)?;
    st.library.retry_parse(&user.user_id, &book_id).await?;
    Ok(StatusCode::ACCEPTED)
}

async fn handle_delete_book(
    State(st): State<Arc<LibraryApiState>>,
    headers: HeaderMap,
    Path(book_id): Path<String>,
) -> Result<StatusCode, AppError> {
    let user = extract_bearer_user(&headers, &st.jwt_secret)?;
    st.library.delete_user_book(&user.user_id, &book_id).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn handle_search(
    State(st): State<Arc<LibraryApiState>>,
    headers: HeaderMap,
    Query(params): Query<SearchParams>,
) -> Result<Json<crate::library::service::SearchResponse>, AppError> {
    let user = extract_bearer_user(&headers, &st.jwt_secret)?;
    let scope = params.scope.as_deref().unwrap_or("all");
    Ok(Json(st.library.search_fts(&user.user_id, &params.q, scope).await?))
}

async fn handle_admin_storage_status(
    State(st): State<Arc<LibraryApiState>>,
    headers: HeaderMap,
) -> Result<Json<StorageStatusResponse>, AppError> {
    let user = extract_bearer_user(&headers, &st.jwt_secret)?;
    if user.role != "admin" {
        return Err(AppError::Forbidden("admin role required".into()));
    }
    Ok(Json(st.library.get_storage_status().await?))
}

async fn handle_admin_storage_maintenance(
    State(st): State<Arc<LibraryApiState>>,
    headers: HeaderMap,
) -> Result<StatusCode, AppError> {
    let user = extract_bearer_user(&headers, &st.jwt_secret)?;
    if user.role != "admin" {
        return Err(AppError::Forbidden("admin role required".into()));
    }
    st.library.trigger_maintenance()?;
    Ok(StatusCode::ACCEPTED)
}
