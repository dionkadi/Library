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

/// Upper bound on tracked client keys so spoofed IPs cannot grow memory without limit.
pub const RATE_LIMIT_MAX_BUCKETS: usize = 10_000;
/// Number of oldest buckets evicted per capacity event to amortize sorting.
const RATE_LIMIT_EVICT_BATCH: usize = 64;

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
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        if now.duration_since(state.last_cleanup) >= self.window {
            state
                .buckets
                .retain(|_, (_, started)| now.duration_since(*started) < self.window);
            state.last_cleanup = now;
        }
        if !state.buckets.contains_key(key) && state.buckets.len() >= RATE_LIMIT_MAX_BUCKETS {
            // Try dropping expired buckets first; if still full, evict an oldest batch.
            state
                .buckets
                .retain(|_, (_, started)| now.duration_since(*started) < self.window);
            if state.buckets.len() >= RATE_LIMIT_MAX_BUCKETS {
                let mut by_age: Vec<(&String, Instant)> = state
                    .buckets
                    .iter()
                    .map(|(k, (_, started))| (k, *started))
                    .collect();
                by_age.sort_by_key(|(_, started)| *started);
                let excess = state.buckets.len() + 1 - RATE_LIMIT_MAX_BUCKETS;
                let remove_count = excess.max(RATE_LIMIT_EVICT_BATCH).min(by_age.len());
                let evicted: Vec<String> = by_age
                    .into_iter()
                    .take(remove_count)
                    .map(|(k, _)| k.clone())
                    .collect();
                for old_key in evicted {
                    state.buckets.remove(&old_key);
                }
            }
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
        self.state.lock().unwrap_or_else(|e| e.into_inner()).buckets.len()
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

#[cfg(test)]
mod rate_limiter_tests {
    use super::{RateLimiter, RATE_LIMIT_MAX_BUCKETS};
    use std::time::Duration;

    #[test]
    fn survives_poisoned_mutex() {
        let limiter = RateLimiter::new(5, Duration::from_secs(60));
        let poisoned = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _guard = limiter.state.lock().unwrap_or_else(|e| e.into_inner());
            panic!("simulated panic while holding rate limiter lock");
        }));
        assert!(poisoned.is_err());
        assert!(limiter.check("1.2.3.4").is_ok());
        assert_eq!(limiter.active_keys(), 1);
    }

    #[test]
    fn rate_limiter_caps_buckets_and_keeps_newest_tracked() {
        let limiter = RateLimiter::new(2, Duration::from_secs(60));
        for i in 0..RATE_LIMIT_MAX_BUCKETS {
            assert!(limiter.check(&format!("10.0.{}.{}", i / 250, i % 250)).is_ok());
        }
        assert_eq!(limiter.active_keys(), RATE_LIMIT_MAX_BUCKETS);

        // Inserting a new key at capacity evicts an old batch, not the newest key.
        let newest = "10.9.9.9";
        assert!(limiter.check(newest).is_ok());
        assert!(limiter.active_keys() <= RATE_LIMIT_MAX_BUCKETS);
        assert!(limiter.check(newest).is_ok());
        assert!(matches!(
            limiter.check(newest),
            Err(crate::error::AppError::TooManyRequests(_))
        ));
    }
}
