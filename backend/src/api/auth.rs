use crate::api::middleware::{extract_bearer_user, RateLimiter};
use crate::auth::service::{AuthService, SessionSummary, UserPublic};
use crate::error::AppError;
use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    routing::{delete, get, post},
    Json, Router,
};
use axum_extra::extract::cookie::{Cookie, CookieJar, SameSite};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use time::Duration as TimeDuration;

const REFRESH_COOKIE: &str = "lib_refresh";

pub struct AuthApiState {
    pub service: Arc<AuthService>,
    pub rate_limiter: Arc<RateLimiter>,
    /// Separate, more generous per-IP limiter for token refresh (silent re-auth).
    pub refresh_rate_limiter: Arc<RateLimiter>,
    pub cookie_secure: bool,
}

#[derive(Deserialize)]
struct BootstrapReq {
    bootstrap_token: String,
    username: String,
    email: String,
    password: String,
}

#[derive(Deserialize)]
struct RegisterReq {
    invite_code: String,
    username: String,
    email: String,
    password: String,
}

#[derive(Deserialize)]
struct LoginReq {
    identifier: String,
    password: String,
    device_id: String,
    device_name: String,
}

#[derive(Deserialize)]
struct InviteReq {
    role: String,
    ttl_hours: Option<i64>,
}

#[derive(Serialize)]
struct AccessRes {
    access_token: String,
    user: UserPublic,
}

#[derive(Serialize)]
struct InviteRes {
    invite_code: String,
}

fn client_ip_key(headers: &HeaderMap) -> String {
    headers
        .get("cf-connecting-ip")
        .or_else(|| headers.get("x-forwarded-for"))
        .and_then(|v| v.to_str().ok())
        .unwrap_or("local")
        .to_string()
}

fn build_refresh_cookie(token: String, secure: bool) -> Cookie<'static> {
    Cookie::build((REFRESH_COOKIE, token))
        .http_only(true)
        .secure(secure)
        .same_site(SameSite::Lax)
        .path("/api/auth")
        .max_age(TimeDuration::days(30))
        .build()
}

pub fn auth_router(state: Arc<AuthApiState>) -> Router {
    Router::new()
        .route("/api/auth/bootstrap", post(handle_bootstrap))
        .route("/api/auth/register", post(handle_register))
        .route("/api/auth/login", post(handle_login))
        .route("/api/auth/refresh", post(handle_refresh))
        .route("/api/auth/logout", post(handle_logout))
        .route("/api/auth/sessions", get(handle_list_sessions))
        .route("/api/auth/sessions/{id}", delete(handle_revoke_session))
        .route("/api/admin/invitations", post(handle_create_invite))
        .route("/robots.txt", get(|| async { "User-agent: *\nDisallow: /\n" }))
        .with_state(state)
}

async fn handle_bootstrap(
    State(st): State<Arc<AuthApiState>>,
    headers: HeaderMap,
    Json(req): Json<BootstrapReq>,
) -> Result<Json<UserPublic>, AppError> {
    st.rate_limiter.check(&client_ip_key(&headers))?;
    let user = st
        .service
        .bootstrap_admin(&req.bootstrap_token, &req.username, &req.email, &req.password)
        .await?;
    Ok(Json(user))
}

async fn handle_register(
    State(st): State<Arc<AuthApiState>>,
    headers: HeaderMap,
    Json(req): Json<RegisterReq>,
) -> Result<Json<UserPublic>, AppError> {
    st.rate_limiter.check(&client_ip_key(&headers))?;
    let user = st
        .service
        .register_with_invite(&req.invite_code, &req.username, &req.email, &req.password)
        .await?;
    Ok(Json(user))
}

async fn handle_login(
    State(st): State<Arc<AuthApiState>>,
    headers: HeaderMap,
    jar: CookieJar,
    Json(req): Json<LoginReq>,
) -> Result<(CookieJar, Json<AccessRes>), AppError> {
    st.rate_limiter.check(&client_ip_key(&headers))?;
    let tokens = st
        .service
        .login(&req.identifier, &req.password, &req.device_id, &req.device_name)
        .await?;
    let jar = jar.add(build_refresh_cookie(tokens.refresh_token, st.cookie_secure));
    Ok((
        jar,
        Json(AccessRes {
            access_token: tokens.access_token,
            user: tokens.user,
        }),
    ))
}

async fn handle_refresh(
    State(st): State<Arc<AuthApiState>>,
    headers: HeaderMap,
    jar: CookieJar,
) -> Result<(CookieJar, Json<AccessRes>), AppError> {
    st.refresh_rate_limiter.check(&client_ip_key(&headers))?;
    let cookie = jar
        .get(REFRESH_COOKIE)
        .ok_or_else(|| AppError::Unauthorized("missing refresh cookie".into()))?;
    let tokens = st.service.refresh(cookie.value()).await?;
    let jar = jar.add(build_refresh_cookie(tokens.refresh_token, st.cookie_secure));
    Ok((
        jar,
        Json(AccessRes {
            access_token: tokens.access_token,
            user: tokens.user,
        }),
    ))
}

async fn handle_logout(
    State(st): State<Arc<AuthApiState>>,
    jar: CookieJar,
) -> Result<(CookieJar, StatusCode), AppError> {
    if let Some(cookie) = jar.get(REFRESH_COOKIE) {
        st.service.logout(cookie.value()).await?;
    }
    let jar = jar.remove(Cookie::build((REFRESH_COOKIE, "")).path("/api/auth").build());
    Ok((jar, StatusCode::NO_CONTENT))
}

async fn handle_list_sessions(
    State(st): State<Arc<AuthApiState>>,
    headers: HeaderMap,
) -> Result<Json<Vec<SessionSummary>>, AppError> {
    let user = extract_bearer_user(&headers, st.service.jwt_secret())?;
    Ok(Json(st.service.list_sessions(&user.user_id).await?))
}

async fn handle_revoke_session(
    State(st): State<Arc<AuthApiState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<StatusCode, AppError> {
    let user = extract_bearer_user(&headers, st.service.jwt_secret())?;
    st.service.revoke_session(&user.user_id, &id).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn handle_create_invite(
    State(st): State<Arc<AuthApiState>>,
    headers: HeaderMap,
    Json(req): Json<InviteReq>,
) -> Result<Json<InviteRes>, AppError> {
    let user = extract_bearer_user(&headers, st.service.jwt_secret())?;
    if user.role != "admin" {
        return Err(AppError::Forbidden("admin role required".into()));
    }
    let code = st
        .service
        .create_invitation(&user.user_id, &req.role, req.ttl_hours.unwrap_or(72))
        .await?;
    Ok(Json(InviteRes { invite_code: code }))
}
