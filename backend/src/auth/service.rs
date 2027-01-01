use super::jwt::sign_access_token;
use super::password::{hash_password, verify_password};
use crate::db::{new_id, now_ms, DbPools};
use crate::error::AppError;
use rand::Rng;
use serde::Serialize;
use sha2::{Digest, Sha256};

const REFRESH_TTL_MS: i64 = 30 * 24 * 60 * 60 * 1000;

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
pub struct UserPublic {
    pub id: String,
    pub username: String,
    pub email: String,
    pub role: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct AuthTokens {
    pub access_token: String,
    pub refresh_token: String,
    pub user: UserPublic,
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
pub struct SessionSummary {
    pub id: String,
    pub device_id: String,
    pub device_name: String,
    pub created_at: i64,
    pub last_used_at: i64,
}

pub struct AuthService {
    pools: DbPools,
    jwt_secret: String,
    bootstrap_token: Option<String>,
}

fn random_hex_token(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    rand::rng().fill_bytes(&mut buf);
    hex::encode(buf)
}

fn sha256_hex(input: &str) -> String {
    hex::encode(Sha256::digest(input.as_bytes()))
}

fn sha256_bytes(input: &str) -> [u8; 32] {
    Sha256::digest(input.as_bytes()).into()
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn normalize_username(username: &str) -> Result<String, AppError> {
    let trimmed = username.trim();
    let len = trimmed.chars().count();
    if len == 0 || len > 64 {
        return Err(AppError::BadRequest("username must be 1-64 characters".into()));
    }
    Ok(trimmed.to_string())
}

fn normalize_email(email: &str) -> Result<String, AppError> {
    let trimmed = email.trim();
    let len = trimmed.chars().count();
    if len < 3 || len > 254 || !trimmed.contains('@') {
        return Err(AppError::BadRequest("invalid email".into()));
    }
    Ok(trimmed.to_string())
}

fn normalize_device_name(device_name: &str) -> String {
    device_name.trim().chars().take(128).collect()
}

impl AuthService {
    pub fn new(pools: DbPools, jwt_secret: String, bootstrap_token: Option<String>) -> Self {
        Self {
            pools,
            jwt_secret,
            bootstrap_token,
        }
    }

    pub fn jwt_secret(&self) -> &str {
        &self.jwt_secret
    }

    pub async fn bootstrap_admin(
        &self,
        token: &str,
        username: &str,
        email: &str,
        password: &str,
    ) -> Result<UserPublic, AppError> {
        let expected = self
            .bootstrap_token
            .as_deref()
            .ok_or_else(|| AppError::Forbidden("bootstrap disabled".into()))?;
        // Compare SHA-256 digests in constant time to avoid token-length/timing leaks.
        if !constant_time_eq(&sha256_bytes(token), &sha256_bytes(expected)) {
            return Err(AppError::Unauthorized("invalid bootstrap token".into()));
        }
        let username = normalize_username(username)?;
        let email = normalize_email(email)?;
        if password.len() < 8 {
            return Err(AppError::BadRequest("password must be at least 8 chars".into()));
        }

        let pw_hash = hash_password(password.to_string()).await?;
        let user_id = new_id();
        let now = now_ms();

        let mut tx = self.pools.write.begin().await?;
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM users")
            .fetch_one(&mut *tx)
            .await?;
        if count > 0 {
            return Err(AppError::Conflict("admin already initialized".into()));
        }

        sqlx::query(
            "INSERT INTO users (id, username, email, password_hash, role, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, 'admin', ?5, ?5)",
        )
        .bind(&user_id)
        .bind(&username)
        .bind(&email)
        .bind(&pw_hash)
        .bind(now)
        .execute(&mut *tx)
        .await?;

        sqlx::query("INSERT INTO sync_counters (user_id, current_version) VALUES (?1, 0)")
            .bind(&user_id)
            .execute(&mut *tx)
            .await?;

        tx.commit().await?;
        Ok(UserPublic {
            id: user_id,
            username,
            email,
            role: "admin".to_string(),
        })
    }

    pub async fn create_invitation(
        &self,
        admin_user_id: &str,
        role: &str,
        ttl_hours: i64,
    ) -> Result<String, AppError> {
        if role != "admin" && role != "member" {
            return Err(AppError::BadRequest("invalid role".into()));
        }
        let code = random_hex_token(16);
        let code_hash = sha256_hex(&code);
        let now = now_ms();
        let expires_at = now + ttl_hours.clamp(1, 720) * 3600 * 1000;

        sqlx::query(
            "INSERT INTO invitations (code_hash, created_by, role, expires_at, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5)",
        )
        .bind(&code_hash)
        .bind(admin_user_id)
        .bind(role)
        .bind(expires_at)
        .bind(now)
        .execute(&self.pools.write)
        .await?;

        Ok(code)
    }

    pub async fn register_with_invite(
        &self,
        invite_code: &str,
        username: &str,
        email: &str,
        password: &str,
    ) -> Result<UserPublic, AppError> {
        let username = normalize_username(username)?;
        let email = normalize_email(email)?;
        if password.len() < 8 {
            return Err(AppError::BadRequest("password must be at least 8 chars".into()));
        }
        let pw_hash = hash_password(password.to_string()).await?;
        let code_hash = sha256_hex(invite_code);
        let user_id = new_id();
        let now = now_ms();

        let mut tx = self.pools.write.begin().await?;
        let inv: Option<(String, i64, Option<String>)> = sqlx::query_as(
            "SELECT role, expires_at, used_by FROM invitations WHERE code_hash = ?1",
        )
        .bind(&code_hash)
        .fetch_optional(&mut *tx)
        .await?;

        let (role, expires_at, used_by) =
            inv.ok_or_else(|| AppError::Unauthorized("invalid invitation code".into()))?;
        if used_by.is_some() || expires_at < now {
            return Err(AppError::Unauthorized("invitation expired or already used".into()));
        }

        sqlx::query(
            "INSERT INTO users (id, username, email, password_hash, role, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)",
        )
        .bind(&user_id)
        .bind(&username)
        .bind(&email)
        .bind(&pw_hash)
        .bind(&role)
        .bind(now)
        .execute(&mut *tx)
        .await
        .map_err(|_| AppError::Conflict("username or email already exists".into()))?;

        sqlx::query("INSERT INTO sync_counters (user_id, current_version) VALUES (?1, 0)")
            .bind(&user_id)
            .execute(&mut *tx)
            .await?;

        sqlx::query("UPDATE invitations SET used_by = ?1, used_at = ?2 WHERE code_hash = ?3")
            .bind(&user_id)
            .bind(now)
            .bind(&code_hash)
            .execute(&mut *tx)
            .await?;

        tx.commit().await?;
        Ok(UserPublic {
            id: user_id,
            username,
            email,
            role,
        })
    }

    pub async fn login(
        &self,
        identifier: &str,
        password: &str,
        device_id: &str,
        device_name: &str,
    ) -> Result<AuthTokens, AppError> {
        let identifier = identifier.trim();
        let device_name = normalize_device_name(device_name);
        let row: Option<(String, String, String, String, String, Option<i64>)> = sqlx::query_as(
            "SELECT id, username, email, password_hash, role, disabled_at
             FROM users WHERE username = ?1 OR email = ?1",
        )
        .bind(identifier)
        .fetch_optional(&self.pools.read)
        .await?;

        let (id, username, email, pw_hash, role, disabled_at) =
            row.ok_or_else(|| AppError::Unauthorized("invalid credentials".into()))?;
        if disabled_at.is_some() {
            return Err(AppError::Forbidden("account disabled".into()));
        }
        if !verify_password(password.to_string(), pw_hash).await? {
            return Err(AppError::Unauthorized("invalid credentials".into()));
        }

        let session_id = new_id();
        let refresh_token = format!("{session_id}.{}", random_hex_token(32));
        let token_hash = sha256_hex(&refresh_token);
        let now = now_ms();

        sqlx::query(
            "INSERT INTO sessions (id, user_id, refresh_token_hash, device_id, device_name, expires_at, created_at, last_used_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)",
        )
        .bind(&session_id)
        .bind(&id)
        .bind(&token_hash)
        .bind(device_id)
        .bind(&device_name)
        .bind(now + REFRESH_TTL_MS)
        .bind(now)
        .execute(&self.pools.write)
        .await?;

        let access_token = sign_access_token(&id, &role, &self.jwt_secret)?;
        Ok(AuthTokens {
            access_token,
            refresh_token,
            user: UserPublic {
                id,
                username,
                email,
                role,
            },
        })
    }

    pub async fn refresh(&self, refresh_token: &str) -> Result<AuthTokens, AppError> {
        let (session_id, _) = refresh_token
            .split_once('.')
            .ok_or_else(|| AppError::Unauthorized("malformed refresh token".into()))?;
        let token_hash = sha256_hex(refresh_token);
        let now = now_ms();

        let mut tx = self.pools.write.begin().await?;
        let row: Option<(String, String, i64, Option<i64>)> = sqlx::query_as(
            "SELECT user_id, refresh_token_hash, expires_at, revoked_at FROM sessions WHERE id = ?1",
        )
        .bind(session_id)
        .fetch_optional(&mut *tx)
        .await?;

        let (user_id, stored_hash, expires_at, revoked_at) =
            row.ok_or_else(|| AppError::Unauthorized("session not found".into()))?;

        // Replay detection: hash mismatch on active session revokes the session immediately
        if stored_hash != token_hash || revoked_at.is_some() || expires_at < now {
            sqlx::query("UPDATE sessions SET revoked_at = ?1 WHERE id = ?2")
                .bind(now)
                .bind(session_id)
                .execute(&mut *tx)
                .await?;
            tx.commit().await?;
            return Err(AppError::Unauthorized("refresh token invalid or replayed".into()));
        }

        let new_refresh = format!("{session_id}.{}", random_hex_token(32));
        let new_hash = sha256_hex(&new_refresh);
        sqlx::query(
            "UPDATE sessions SET refresh_token_hash = ?1, expires_at = ?2, last_used_at = ?3 WHERE id = ?4",
        )
        .bind(&new_hash)
        .bind(now + REFRESH_TTL_MS)
        .bind(now)
        .bind(session_id)
        .execute(&mut *tx)
        .await?;

        let user: UserPublic = sqlx::query_as(
            "SELECT id, username, email, role FROM users WHERE id = ?1 AND disabled_at IS NULL",
        )
        .bind(&user_id)
        .fetch_one(&mut *tx)
        .await?;

        tx.commit().await?;
        let access_token = sign_access_token(&user.id, &user.role, &self.jwt_secret)?;
        Ok(AuthTokens {
            access_token,
            refresh_token: new_refresh,
            user,
        })
    }

    pub async fn logout(&self, refresh_token: &str) -> Result<(), AppError> {
        let hash = sha256_hex(refresh_token);
        sqlx::query("UPDATE sessions SET revoked_at = ?1 WHERE refresh_token_hash = ?2")
            .bind(now_ms())
            .bind(&hash)
            .execute(&self.pools.write)
            .await?;
        Ok(())
    }

    pub async fn list_sessions(&self, user_id: &str) -> Result<Vec<SessionSummary>, AppError> {
        let rows = sqlx::query_as::<_, SessionSummary>(
            "SELECT id, device_id, device_name, created_at, last_used_at
             FROM sessions WHERE user_id = ?1 AND revoked_at IS NULL AND expires_at > ?2
             ORDER BY last_used_at DESC",
        )
        .bind(user_id)
        .bind(now_ms())
        .fetch_all(&self.pools.read)
        .await?;
        Ok(rows)
    }

    pub async fn revoke_session(&self, user_id: &str, session_id: &str) -> Result<(), AppError> {
        sqlx::query("UPDATE sessions SET revoked_at = ?1 WHERE id = ?2 AND user_id = ?3")
            .bind(now_ms())
            .bind(session_id)
            .bind(user_id)
            .execute(&self.pools.write)
            .await?;
        Ok(())
    }
}
