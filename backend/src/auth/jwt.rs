use crate::error::AppError;
use jsonwebtoken::{decode, encode, DecodingKey, EncodingKey, Header, Validation};
use serde::{Deserialize, Serialize};
use std::time::{SystemTime, UNIX_EPOCH};

pub const ACCESS_TOKEN_TTL_SECS: u64 = 15 * 60;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccessClaims {
    pub sub: String,
    pub role: String,
    pub exp: usize,
}

#[derive(Debug, Clone)]
pub struct AuthUser {
    pub user_id: String,
    pub role: String,
}

pub fn sign_access_token(user_id: &str, role: &str, secret: &str) -> Result<String, AppError> {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let claims = AccessClaims {
        sub: user_id.to_string(),
        role: role.to_string(),
        exp: (now + ACCESS_TOKEN_TTL_SECS) as usize,
    };
    let key = EncodingKey::from_secret(secret.as_bytes())
        .map_err(|e| AppError::Internal(format!("jwt key: {e}")))?;
    encode(&Header::default(), &claims, &key)
        .map_err(|e| AppError::Internal(format!("jwt sign: {e}")))
}

pub fn verify_access_token(token: &str, secret: &str) -> Result<AuthUser, AppError> {
    let key = DecodingKey::from_secret(secret.as_bytes())
        .map_err(|e| AppError::Internal(format!("jwt key: {e}")))?;
    let data = decode::<AccessClaims>(token, &key, &Validation::default())
        .map_err(|_| AppError::Unauthorized("invalid or expired access token".into()))?;
    Ok(AuthUser {
        user_id: data.claims.sub,
        role: data.claims.role,
    })
}
