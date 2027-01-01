use crate::auth::jwt::{verify_access_token, AuthUser};
use crate::error::AppError;
use axum::{
    extract::Request,
    http::{header, Extensions, HeaderMap, HeaderValue, StatusCode, Version},
    middleware::Next,
    response::Response,
};
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tower_http::compression::predicate::{DefaultPredicate, NotForContentType, Predicate};

struct RateLimiterState {
    buckets: HashMap<String, (u32, Instant)>,
    last_cleanup: Instant,
}

pub struct RateLimiter {
    max_requests: u32,
    window: Duration,
    state: Mutex<RateLimiterState>,
}

impl RateLimiter {
    pub fn new(max_requests: u32, window: Duration) -> Self {
        Self {
            max_requests,
            window,
            state: Mutex::new(RateLimiterState {
                buckets: HashMap::new(),
                last_cleanup: Instant::now(),
            }),
        }
    }

    pub fn check(&self, key: &str) -> Result<(), AppError> {
        let mut state = self.state.lock().unwrap();
        let now = Instant::now();
        if now.duration_since(state.last_cleanup) >= self.window {
            state
                .buckets
                .retain(|_, (_, started)| now.duration_since(*started) < self.window);
            state.last_cleanup = now;
        }
        let entry = state.buckets.entry(key.to_string()).or_insert((0, now));
        if now.duration_since(entry.1) >= self.window {
            *entry = (1, now);
            return Ok(());
        }
        if entry.0 >= self.max_requests {
            return Err(AppError::TooManyRequests("请求过于频繁，请稍后再试".into()));
        }
        entry.0 += 1;
        Ok(())
    }

    pub fn active_keys(&self) -> usize {
        self.state.lock().unwrap().buckets.len()
    }
}

pub fn compression_predicate() -> impl Predicate + Clone {
    DefaultPredicate::new()
        .and(NotForContentType::IMAGES)
        .and(NotForContentType::const_new("application/epub+zip"))
        .and(NotForContentType::const_new("application/pdf"))
        .and(
            |status: StatusCode, _version: Version, _headers: &HeaderMap, _extensions: &Extensions| {
                status != StatusCode::PARTIAL_CONTENT
            },
        )
}

pub async fn security_headers_middleware(req: Request, next: Next) -> Response {
    let mut res = next.run(req).await;
    let headers = res.headers_mut();
    headers.insert("X-Robots-Tag", HeaderValue::from_static("noindex, nofollow"));
    headers.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    headers.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("SAMEORIGIN"));
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(
            "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline' blob:; img-src 'self' blob: data:; font-src 'self' blob: data:; frame-src 'self' blob:; frame-ancestors 'self'; connect-src 'self' https://*.r2.cloudflarestorage.com;",
        ),
    );
    res
}

pub fn extract_bearer_user(req_headers: &HeaderMap, jwt_secret: &str) -> Result<AuthUser, AppError> {
    let auth = req_headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer "))
        .ok_or_else(|| AppError::Unauthorized("missing bearer token".into()))?;
    verify_access_token(auth, jwt_secret)
}
