//! Companion v1.0 Multi-Factor Auth Engine (§10.1, P0-4, G11):
//! - Argon2id passphrase hashing stored in `SecretVault` (OS Keychain / test vault)
//! - Exponential backoff brute-force rate limiting
//! - Single-use QR / 6-digit desktop pairing challenge enrollment -> `device_grants`
//! - HMAC-SHA256 signed `Secure; HttpOnly; SameSite=Strict` session cookies + per-session CSRF token
//! - Exact `Origin` + constant-time `X-ACR-CSRF` header check on every mutation
//! - Cloudflare Access JWT structural + `aud`/`exp` verification in Named Tunnel mode

use std::collections::HashMap;
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use acr_core::error::{CoreError, CoreResult, RejectionCode};
use acr_core::ids::{DeviceId, RedactedSecret};
use acr_core::policy::{CompanionTransportMode, Principal};
use acr_core::sqlite::SqliteStore;
use argon2::password_hash::SaltString;
use argon2::{Argon2, PasswordHash, PasswordHasher, PasswordVerifier};
use async_trait::async_trait;
use axum::http::header::{COOKIE, ORIGIN};
use axum::http::HeaderMap;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use chrono::{DateTime, Duration as ChronoDuration, Utc};
use hmac::{Hmac, Mac};
use rsa::pkcs1v15::Pkcs1v15Sign;
use rsa::traits::PublicKeyParts;
use rsa::{BigUint, RsaPublicKey};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tokio::sync::Semaphore;
use uuid::Uuid;

use crate::companion::CompanionAuthService;
use crate::vault::SecretVault;

type HmacSha256 = Hmac<Sha256>;

const VAULT_PASSPHRASE_HASH_KEY: &str = "companion_argon2id_hash";
const VAULT_SESSION_SIGNING_KEY: &str = "companion_session_signing_key";
const SESSION_COOKIE_NAME: &str = "acr_session";
const CSRF_HEADER_NAME: &str = "x-acr-csrf";
const CF_ACCESS_JWT_HEADER: &str = "cf-access-jwt-assertion";
const STANDARD_SESSION_TTL_HOURS: i64 = 24;
const DESKTOP_SESSION_TTL_HOURS: i64 = 24 * 7;
const MIN_RSA_MODULUS_BITS: usize = 2048;
const MAX_BACKOFF_ENTRIES: usize = 1024;

/// Cryptographic verifier for Cloudflare Access JWT assertions (`Cf-Access-Jwt-Assertion`, P0-06).
pub trait CloudflareAccessVerifier: Send + Sync {
    fn verify_jwt(&self, jwt: &str, expected_aud: &str) -> CoreResult<()>;

    /// Verifies the JWT and returns its authenticated `exp` timestamp for live WS session bounds (P1-13).
    fn verify_jwt_with_expiry(
        &self,
        jwt: &str,
        expected_aud: &str,
    ) -> CoreResult<Option<DateTime<Utc>>> {
        self.verify_jwt(jwt, expected_aud)?;
        Ok(extract_jwt_exp_unchecked(jwt))
    }
}

fn extract_jwt_exp_unchecked(jwt: &str) -> Option<DateTime<Utc>> {
    let payload_b64 = jwt.split('.').nth(1)?;
    let bytes = URL_SAFE_NO_PAD.decode(payload_b64).ok()?;
    let claims: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    let exp = claims.get("exp")?.as_i64()?;
    DateTime::from_timestamp(exp, 0)
}

fn validate_rsa_public_key_policy(pub_key: &RsaPublicKey) -> CoreResult<()> {
    // Use exact modulus bit length `n().bits()` (never byte-rounded `size() * 8`, P0-06 -> P1).
    let bits = pub_key.n().bits();
    if bits < MIN_RSA_MODULUS_BITS {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            format!(
                "RSA public key modulus ({bits} bits) is below minimum policy ({MIN_RSA_MODULUS_BITS} bits)"
            ),
        ));
    }
    let e = pub_key.e();
    let e_is_odd = (e.to_bytes_le().first().copied().unwrap_or(0) & 1) == 1;
    if e < &BigUint::from(3u32) || !e_is_odd {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "RSA public exponent must be an odd integer >= 3",
        ));
    }
    Ok(())
}

/// Production pure-Rust RS256 / JWKS Cloudflare Access JWT verifier (`P0-06 -> P1`).
/// Verifies RSA PKCS#1 v1.5 SHA-256 signatures against pinned team issuer JWKS keys
/// (`kid`, `kty == "RSA"`, base64url `n`/`e`), pinned `alg == "RS256"`, `iss`, `aud`, `exp`, and `nbf`.
pub struct Rs256JwksCloudflareAccessVerifier {
    expected_iss: String,
    keys: RwLock<HashMap<String, RsaPublicKey>>,
}

#[derive(Deserialize)]
struct JwksDocument {
    keys: Vec<JwkEntry>,
}

#[derive(Deserialize)]
struct JwkEntry {
    kid: String,
    kty: String,
    n: String,
    e: String,
}

impl Rs256JwksCloudflareAccessVerifier {
    /// Creates an RS256 JWKS verifier from an issuer URL and initial JWKS JSON document.
    pub fn from_jwks_json(expected_iss: impl Into<String>, jwks_json: &str) -> CoreResult<Self> {
        let verifier = Self {
            expected_iss: expected_iss.into(),
            keys: RwLock::new(HashMap::new()),
        };
        verifier.update_jwks_json(jwks_json)?;
        Ok(verifier)
    }

    /// Creates an RS256 verifier directly from a `(kid, RsaPublicKey)` pair enforcing `>= 2048`-bit modulus (P0-06).
    pub fn from_public_key(
        expected_iss: impl Into<String>,
        kid: impl Into<String>,
        public_key: RsaPublicKey,
    ) -> CoreResult<Self> {
        let kid_str = kid.into();
        if kid_str.trim().is_empty() {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "RSA key id (kid) must be non-empty",
            ));
        }
        validate_rsa_public_key_policy(&public_key)?;
        let mut map = HashMap::new();
        map.insert(kid_str, public_key);
        Ok(Self {
            expected_iss: expected_iss.into(),
            keys: RwLock::new(map),
        })
    }

    /// Atomically rotates/refreshes JWKS public keys from a Cloudflare `/cdn-cgi/access/certs` document.
    /// Enforces `>= 2048`-bit RSA modulus policy and rejects duplicate `kid` entries (P0-06 -> P1).
    pub fn update_jwks_json(&self, jwks_json: &str) -> CoreResult<usize> {
        let doc: JwksDocument = serde_json::from_str(jwks_json).map_err(|e| {
            CoreError::rejected(
                RejectionCode::InvalidInput,
                format!("invalid JWKS JSON: {e}"),
            )
        })?;
        let mut next = HashMap::new();
        for entry in doc.keys {
            if entry.kty != "RSA" {
                continue;
            }
            if entry.kid.trim().is_empty() {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    "JWKS RSA entry has empty kid",
                ));
            }
            if next.contains_key(&entry.kid) {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    format!("duplicate kid `{}` in JWKS document", entry.kid),
                ));
            }
            let n_bytes = URL_SAFE_NO_PAD.decode(&entry.n).map_err(|_| {
                CoreError::rejected(RejectionCode::InvalidInput, "invalid JWK modulus base64url")
            })?;
            let e_bytes = URL_SAFE_NO_PAD.decode(&entry.e).map_err(|_| {
                CoreError::rejected(
                    RejectionCode::InvalidInput,
                    "invalid JWK exponent base64url",
                )
            })?;
            let pub_key = RsaPublicKey::new(
                BigUint::from_bytes_be(&n_bytes),
                BigUint::from_bytes_be(&e_bytes),
            )
            .map_err(|e| {
                CoreError::rejected(RejectionCode::InvalidInput, format!("invalid RSA JWK: {e}"))
            })?;
            validate_rsa_public_key_policy(&pub_key)?;
            next.insert(entry.kid, pub_key);
        }
        if next.is_empty() {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "JWKS document contained zero usable RSA keys",
            ));
        }
        let count = next.len();
        let mut guard = self
            .keys
            .write()
            .map_err(|_| CoreError::Storage("JWKS lock poisoned".into()))?;
        *guard = next;
        Ok(count)
    }
}

impl CloudflareAccessVerifier for Rs256JwksCloudflareAccessVerifier {
    fn verify_jwt(&self, jwt: &str, expected_aud: &str) -> CoreResult<()> {
        let parts: Vec<&str> = jwt.split('.').collect();
        if parts.len() != 3 || parts[2].len() < 16 {
            return Err(CoreError::rejected(
                RejectionCode::Unauthorized,
                "malformed Cloudflare Access JWT",
            ));
        }
        let header_bytes = URL_SAFE_NO_PAD.decode(parts[0]).map_err(|_| {
            CoreError::rejected(
                RejectionCode::Unauthorized,
                "invalid base64url Cloudflare Access JWT header",
            )
        })?;
        let header: serde_json::Value = serde_json::from_slice(&header_bytes).map_err(|_| {
            CoreError::rejected(
                RejectionCode::Unauthorized,
                "invalid JSON Cloudflare Access JWT header",
            )
        })?;
        if header.get("alg").and_then(serde_json::Value::as_str) != Some("RS256") {
            return Err(CoreError::rejected(
                RejectionCode::Unauthorized,
                "Cloudflare Access JWT must use pinned alg RS256",
            ));
        }
        let kid = header
            .get("kid")
            .and_then(serde_json::Value::as_str)
            .ok_or_else(|| {
                CoreError::rejected(
                    RejectionCode::Unauthorized,
                    "missing kid in Cloudflare Access JWT header",
                )
            })?;

        let pub_key = {
            let guard = self
                .keys
                .read()
                .map_err(|_| CoreError::Storage("JWKS lock poisoned".into()))?;
            guard.get(kid).cloned().ok_or_else(|| {
                CoreError::rejected(
                    RejectionCode::Unauthorized,
                    "unknown Cloudflare Access JWT kid",
                )
            })?
        };

        let sig_bytes = URL_SAFE_NO_PAD.decode(parts[2]).map_err(|_| {
            CoreError::rejected(
                RejectionCode::Unauthorized,
                "invalid base64url Cloudflare Access JWT signature",
            )
        })?;
        let signing_input = format!("{}.{}", parts[0], parts[1]);
        let digest = Sha256::digest(signing_input.as_bytes());
        pub_key
            .verify(Pkcs1v15Sign::new::<Sha256>(), &digest, &sig_bytes)
            .map_err(|_| {
                CoreError::rejected(
                    RejectionCode::Unauthorized,
                    "invalid RS256 Cloudflare Access JWT signature",
                )
            })?;

        let payload_bytes = URL_SAFE_NO_PAD.decode(parts[1]).map_err(|_| {
            CoreError::rejected(
                RejectionCode::Unauthorized,
                "invalid base64url Cloudflare Access JWT payload",
            )
        })?;
        let claims: serde_json::Value = serde_json::from_slice(&payload_bytes).map_err(|_| {
            CoreError::rejected(
                RejectionCode::Unauthorized,
                "invalid JSON Cloudflare Access JWT claims",
            )
        })?;

        if claims.get("iss").and_then(serde_json::Value::as_str) != Some(self.expected_iss.as_str())
        {
            return Err(CoreError::rejected(
                RejectionCode::Unauthorized,
                "Cloudflare Access JWT issuer mismatch",
            ));
        }
        let now = Utc::now().timestamp();
        let exp = claims
            .get("exp")
            .and_then(serde_json::Value::as_i64)
            .unwrap_or(0);
        if exp <= now {
            return Err(CoreError::rejected(
                RejectionCode::Unauthorized,
                "Cloudflare Access JWT expired",
            ));
        }
        if let Some(nbf_val) = claims.get("nbf") {
            let Some(nbf) = nbf_val.as_i64() else {
                return Err(CoreError::rejected(
                    RejectionCode::Unauthorized,
                    "malformed non-integer Cloudflare Access JWT nbf claim",
                ));
            };
            if nbf > now + 30 {
                return Err(CoreError::rejected(
                    RejectionCode::Unauthorized,
                    "Cloudflare Access JWT not yet valid (nbf)",
                ));
            }
        }
        let aud_match = match claims.get("aud") {
            Some(serde_json::Value::String(s)) => s == expected_aud,
            Some(serde_json::Value::Array(arr)) => arr
                .iter()
                .filter_map(serde_json::Value::as_str)
                .any(|s| s == expected_aud),
            _ => false,
        };
        if !aud_match {
            return Err(CoreError::rejected(
                RejectionCode::Unauthorized,
                "Cloudflare Access JWT audience mismatch",
            ));
        }
        Ok(())
    }
}

/// Single-use QR / 6-digit pairing challenge issued on desktop (§10.1, P0-07, P1-14).
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingChallenge {
    pub challenge_id: String,
    pub six_digit_code: String,
    pub authorized_scopes: Vec<String>,
    pub expires_at: DateTime<Utc>,
}

impl std::fmt::Debug for PairingChallenge {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PairingChallenge")
            .field("challenge_id", &self.challenge_id)
            .field("six_digit_code", &"[REDACTED]")
            .field("authorized_scopes", &self.authorized_scopes)
            .field("expires_at", &self.expires_at)
            .finish()
    }
}

/// Issued Companion browser/mobile session credentials (redacted Debug, P1-14).
#[derive(Clone)]
pub struct IssuedCompanionSession {
    pub device_id: DeviceId,
    pub session_cookie_value: String,
    pub csrf_token: String,
    pub expires_at: DateTime<Utc>,
}

impl std::fmt::Debug for IssuedCompanionSession {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("IssuedCompanionSession")
            .field("device_id", &self.device_id)
            .field("session_cookie_value", &"[REDACTED]")
            .field("csrf_token", &"[REDACTED]")
            .field("expires_at", &self.expires_at)
            .finish()
    }
}

#[derive(Clone)]
pub(crate) struct StoredSession {
    pub(crate) device_id: DeviceId,
    pub(crate) csrf_token: String,
    pub(crate) expires_at: DateTime<Utc>,
}

#[derive(Debug, Clone)]
struct BackoffRecord {
    failures: u32,
    blocked_until: Instant,
}

/// Production Companion v1.0 authentication service backed by `SqliteStore` & `SecretVault`.
pub struct DefaultCompanionAuthService {
    store: SqliteStore,
    vault: Arc<dyn SecretVault>,
    transport_mode: CompanionTransportMode,
    cloudflare_access_aud: Option<String>,
    cloudflare_verifier: RwLock<Option<Arc<dyn CloudflareAccessVerifier>>>,
    signing_key: Vec<u8>,
    pairing_challenges: Mutex<HashMap<String, PairingChallenge>>,
    sessions: Mutex<HashMap<String, StoredSession>>,
    rate_limits: Arc<Mutex<HashMap<String, BackoffRecord>>>,
    argon2_permits: Arc<Semaphore>,
}

impl DefaultCompanionAuthService {
    pub fn new(
        store: SqliteStore,
        vault: Arc<dyn SecretVault>,
        transport_mode: CompanionTransportMode,
        cloudflare_access_aud: Option<String>,
    ) -> Self {
        let signing_key = load_or_create_signing_key(vault.as_ref());
        Self {
            store,
            vault,
            transport_mode,
            cloudflare_access_aud,
            cloudflare_verifier: RwLock::new(None),
            signing_key,
            pairing_challenges: Mutex::new(HashMap::new()),
            sessions: Mutex::new(HashMap::new()),
            rate_limits: Arc::new(Mutex::new(HashMap::new())),
            // Bound concurrent Argon2id hashes to prevent CPU/RAM exhaustion (P1-12).
            argon2_permits: Arc::new(Semaphore::new(4)),
        }
    }

    /// Configures the cryptographic Cloudflare Access JWT verifier required for Named Tunnel mode (P0-06).
    pub fn with_cloudflare_verifier(self, verifier: Arc<dyn CloudflareAccessVerifier>) -> Self {
        self.set_cloudflare_verifier(verifier);
        self
    }

    /// Installs or rotates the cryptographic Cloudflare Access JWT verifier at runtime (P0-06).
    pub fn set_cloudflare_verifier(&self, verifier: Arc<dyn CloudflareAccessVerifier>) {
        if let Ok(mut guard) = self.cloudflare_verifier.write() {
            *guard = Some(verifier);
        }
    }

    pub fn passphrase_configured(&self) -> CoreResult<bool> {
        Ok(self.vault.get_secret(VAULT_PASSPHRASE_HASH_KEY)?.is_some())
    }

    /// Minimum character length for the Companion enrollment passphrase.
    pub const MIN_COMPANION_PASSPHRASE_LEN: usize = 6;

    /// Sets or rotates the Companion passphrase hashed with Argon2id inside `SecretVault` (§10.1).
    pub fn set_passphrase(&self, passphrase: &str) -> CoreResult<()> {
        if passphrase.chars().count() < Self::MIN_COMPANION_PASSPHRASE_LEN {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "Companion passphrase must be at least 6 characters",
            ));
        }
        let salt_bytes = Uuid::new_v4().as_bytes().to_vec();
        let salt = SaltString::encode_b64(&salt_bytes)
            .map_err(|e| CoreError::Storage(format!("failed generating Argon2 salt: {e}")))?;
        let hash = Argon2::default()
            .hash_password(passphrase.as_bytes(), &salt)
            .map_err(|e| CoreError::Storage(format!("Argon2id hashing failed: {e}")))?
            .to_string();
        self.vault
            .set_secret(VAULT_PASSPHRASE_HASH_KEY, &RedactedSecret::new(hash))
    }

    /// Offloads Argon2id passphrase verification onto Tokio's blocking pool bounded by an
    /// `OwnedSemaphorePermit` moved INTO `spawn_blocking` AND records backoff accounting inside
    /// the blocking job so cancelled HTTP requests NEVER leak permits or bypass rate limiting (P1-12).
    pub async fn verify_passphrase_async(
        &self,
        client_key: &str,
        passphrase: &str,
    ) -> CoreResult<()> {
        let permit = Arc::clone(&self.argon2_permits)
            .try_acquire_owned()
            .map_err(|_| {
                CoreError::rejected(
                    RejectionCode::PolicyDenied,
                    "too many concurrent authentication attempts; retry shortly",
                )
            })?;
        self.check_backoff(client_key)?;
        let vault = Arc::clone(&self.vault);
        let rate_limits = Arc::clone(&self.rate_limits);
        let key_owned = client_key.to_string();
        let pass_owned = passphrase.to_string();
        let verified = tokio::task::spawn_blocking(move || -> CoreResult<bool> {
            // Keep the owned permit alive AND record failure/success INSIDE the blocking job!
            let _held_permit = permit;
            let stored = vault
                .get_secret(VAULT_PASSPHRASE_HASH_KEY)?
                .ok_or_else(|| {
                    CoreError::rejected(
                        RejectionCode::Unauthorized,
                        "Companion passphrase has not been configured on desktop",
                    )
                })?;
            let parsed = PasswordHash::new(stored.expose_secret())
                .map_err(|_| CoreError::Storage("corrupt Argon2id hash in secret vault".into()))?;
            let ok = Argon2::default()
                .verify_password(pass_owned.as_bytes(), &parsed)
                .is_ok();
            if ok {
                if let Ok(mut guard) = rate_limits.lock() {
                    guard.remove(&key_owned);
                }
            } else {
                record_backoff_failure(&rate_limits, &key_owned);
            }
            Ok(ok)
        })
        .await
        .map_err(|e| CoreError::Storage(format!("Argon2id worker panicked: {e}")))??;

        if !verified {
            return Err(CoreError::rejected(
                RejectionCode::Unauthorized,
                "invalid Companion passphrase",
            ));
        }
        Ok(())
    }

    /// Synchronous passphrase verification wrapper for unit tests / desktop setup (§10.1).
    pub fn verify_passphrase(&self, client_key: &str, passphrase: &str) -> CoreResult<()> {
        self.check_backoff(client_key)?;
        let stored = self
            .vault
            .get_secret(VAULT_PASSPHRASE_HASH_KEY)?
            .ok_or_else(|| {
                CoreError::rejected(
                    RejectionCode::Unauthorized,
                    "Companion passphrase has not been configured on desktop",
                )
            })?;
        let parsed = PasswordHash::new(stored.expose_secret())
            .map_err(|_| CoreError::Storage("corrupt Argon2id hash in secret vault".into()))?;
        let ok = Argon2::default()
            .verify_password(passphrase.as_bytes(), &parsed)
            .is_ok();
        if !ok {
            self.record_failure(client_key);
            return Err(CoreError::rejected(
                RejectionCode::Unauthorized,
                "invalid Companion passphrase",
            ));
        }
        self.clear_backoff(client_key);
        Ok(())
    }

    /// Returns the single verified earliest expiry timestamp across the Companion session cookie
    /// AND Cloudflare Access JWT assertion (when in Named Tunnel mode), failing closed if either
    /// credential fails verification or lacks expiry (P1-13).
    pub fn verify_ws_session_deadline(&self, headers: &HeaderMap) -> CoreResult<DateTime<Utc>> {
        let cookie_exp = self.extract_valid_session(headers)?.expires_at;
        self.combine_ws_deadline(headers, cookie_exp)
    }

    pub async fn verify_ws_session_deadline_async(
        &self,
        headers: &HeaderMap,
    ) -> CoreResult<DateTime<Utc>> {
        let cookie_exp = self.extract_valid_session_async(headers).await?.expires_at;
        self.combine_ws_deadline(headers, cookie_exp)
    }

    fn combine_ws_deadline(
        &self,
        headers: &HeaderMap,
        cookie_exp: DateTime<Utc>,
    ) -> CoreResult<DateTime<Utc>> {
        let access_exp = self.verify_cloudflare_access_jwt_with_expiry(headers)?;
        if self.transport_mode == CompanionTransportMode::CloudflareNamedTunnel {
            let ae = access_exp.ok_or_else(|| {
                CoreError::rejected(
                    RejectionCode::Unauthorized,
                    "Cloudflare Access JWT missing exp claim for WebSocket deadline",
                )
            })?;
            return Ok(ae.min(cookie_exp));
        }
        Ok(match access_exp {
            Some(ae) => ae.min(cookie_exp),
            None => cookie_exp,
        })
    }

    /// Creates a short-lived single-use QR / 6-digit pairing challenge on desktop with default
    /// desktop-authorized scopes (`companion:read`, `companion:write`, §10.1).
    pub fn create_pairing_challenge(&self, ttl_seconds: i64) -> CoreResult<PairingChallenge> {
        self.create_pairing_challenge_with_scopes(
            ttl_seconds,
            vec!["companion:read".to_string(), "companion:write".to_string()],
        )
    }

    /// Creates a desktop-authorized pairing challenge pinned to explicit scopes (P0-07).
    pub fn create_pairing_challenge_with_scopes(
        &self,
        ttl_seconds: i64,
        authorized_scopes: Vec<String>,
    ) -> CoreResult<PairingChallenge> {
        let has_desktop = authorized_scopes
            .iter()
            .any(|s| s == acr_core::policy::COMPANION_DESKTOP_SCOPE);
        if has_desktop
            && authorized_scopes
                .iter()
                .any(|s| s.starts_with("project:") || s.starts_with("seat:"))
        {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "companion:desktop scope cannot be combined with project: or seat: restrictions",
            ));
        }
        let raw = Uuid::new_v4().as_u128();
        let code = format!("{:06}", raw % 1_000_000);
        let challenge = PairingChallenge {
            challenge_id: Uuid::new_v4().to_string(),
            six_digit_code: code,
            authorized_scopes,
            expires_at: Utc::now() + ChronoDuration::seconds(ttl_seconds.clamp(30, 600)),
        };
        let mut guard = self
            .pairing_challenges
            .lock()
            .map_err(|_| CoreError::Storage("pairing mutex poisoned".into()))?;
        guard.insert(challenge.challenge_id.clone(), challenge.clone());
        Ok(challenge)
    }

    /// Cancels an outstanding single-use pairing challenge server-side so its 6-digit code
    /// can no longer be redeemed (e.g. when the user hides the code or switches access tiers).
    pub fn cancel_pairing_challenge(&self, challenge_id: &str) -> CoreResult<bool> {
        let mut guard = self
            .pairing_challenges
            .lock()
            .map_err(|_| CoreError::Storage("pairing mutex poisoned".into()))?;
        Ok(guard.remove(challenge_id).is_some())
    }

    /// Completes per-device enrollment consuming the single-use challenge + verifying passphrase.
    /// Effective device scopes are strictly bounded by the desktop-authorized challenge scopes (P0-07).
    pub async fn enroll_and_issue_session(
        &self,
        client_key: &str,
        passphrase: &str,
        challenge_id: &str,
        six_digit_code: &str,
        device_label: &str,
        requested_scopes: Vec<String>,
    ) -> CoreResult<IssuedCompanionSession> {
        self.verify_passphrase_async(client_key, passphrase).await?;

        let consumed = {
            let mut guard = self
                .pairing_challenges
                .lock()
                .map_err(|_| CoreError::Storage("pairing mutex poisoned".into()))?;
            guard.remove(challenge_id)
        }
        .ok_or_else(|| {
            CoreError::rejected(
                RejectionCode::Conflict,
                "pairing challenge invalid or already consumed",
            )
        })?;

        if consumed.expires_at < Utc::now()
            || consumed
                .six_digit_code
                .as_bytes()
                .ct_eq(six_digit_code.as_bytes())
                .unwrap_u8()
                != 1
        {
            return Err(CoreError::rejected(
                RejectionCode::Conflict,
                "pairing challenge expired or code mismatch",
            ));
        }

        // Preserve mandatory desktop resource restrictions (`project:<id>`, `seat:<id>`)
        // independently of requested action scopes - an enrolling client can narrow actions or
        // further narrow resources, NEVER drop a desktop resource restriction to gain unrestricted
        // campus access (P0-07)!
        let effective_scopes: Vec<String> = if requested_scopes.is_empty() {
            consumed.authorized_scopes.clone()
        } else {
            let auth_actions: Vec<&str> = consumed
                .authorized_scopes
                .iter()
                .map(String::as_str)
                .filter(|s| !s.starts_with("project:") && !s.starts_with("seat:"))
                .collect();
            let auth_projects: Vec<&str> = consumed
                .authorized_scopes
                .iter()
                .map(String::as_str)
                .filter(|s| s.starts_with("project:"))
                .collect();
            let auth_seats: Vec<&str> = consumed
                .authorized_scopes
                .iter()
                .map(String::as_str)
                .filter(|s| s.starts_with("seat:"))
                .collect();

            let mut eff_actions: Vec<String> = Vec::new();
            let mut req_projects: Vec<String> = Vec::new();
            let mut req_seats: Vec<String> = Vec::new();

            for req in requested_scopes {
                if req.starts_with("project:") {
                    if !auth_projects.is_empty() && !auth_projects.iter().any(|p| *p == req) {
                        return Err(CoreError::rejected(
                            RejectionCode::Forbidden,
                            "requested project scope exceeds desktop pairing authorization",
                        ));
                    }
                    if !req_projects.contains(&req) {
                        req_projects.push(req);
                    }
                } else if req.starts_with("seat:") {
                    if !auth_seats.is_empty() && !auth_seats.iter().any(|s| *s == req) {
                        return Err(CoreError::rejected(
                            RejectionCode::Forbidden,
                            "requested seat scope exceeds desktop pairing authorization",
                        ));
                    }
                    if !req_seats.contains(&req) {
                        req_seats.push(req);
                    }
                } else if auth_actions
                    .iter()
                    .any(|a| *a == req || *a == "companion:*")
                {
                    if !eff_actions.contains(&req) {
                        eff_actions.push(req);
                    }
                }
                // Extra unauthorized action scopes are narrowed out by intersection; if zero
                // authorized actions remain, enrollment is rejected below.
            }

            if eff_actions.is_empty() {
                return Err(CoreError::rejected(
                    RejectionCode::Forbidden,
                    "enrollment must include at least one authorized action scope",
                ));
            }

            let mut combined = eff_actions;
            if !auth_projects.is_empty() {
                if req_projects.is_empty() {
                    combined.extend(auth_projects.into_iter().map(ToString::to_string));
                } else {
                    combined.extend(req_projects);
                }
            } else {
                combined.extend(req_projects);
            }
            if !auth_seats.is_empty() {
                if req_seats.is_empty() {
                    combined.extend(auth_seats.into_iter().map(ToString::to_string));
                } else {
                    combined.extend(req_seats);
                }
            } else {
                combined.extend(req_seats);
            }
            combined
        };

        let device_id = format!("dev-{}", Uuid::new_v4().simple());
        self.store
            .enroll_device(&device_id, device_label, &effective_scopes)
            .await?;

        let ttl_hours = if acr_core::policy::scopes_grant_desktop_authority(&effective_scopes) {
            DESKTOP_SESSION_TTL_HOURS
        } else {
            STANDARD_SESSION_TTL_HOURS
        };
        self.issue_persisted_session_for_device(&device_id, ChronoDuration::hours(ttl_hours))
            .await
    }

    /// Issues an HMAC-signed session cookie + per-session CSRF token for an enrolled device (in-memory only; sync test helper).
    pub fn issue_session_for_device(&self, device_id: &str) -> CoreResult<IssuedCompanionSession> {
        let (issued, _) =
            self.issue_session_inner(device_id, ChronoDuration::hours(STANDARD_SESSION_TTL_HOURS))?;
        Ok(issued)
    }

    /// Issues an HMAC-signed session cookie + CSRF token and persists its SHA-256 hash in SQLite so
    /// the session survives host daemon restarts while honoring immediate revocation.
    pub async fn issue_persisted_session_for_device(
        &self,
        device_id: &str,
        ttl: ChronoDuration,
    ) -> CoreResult<IssuedCompanionSession> {
        let (issued, session_id) = self.issue_session_inner(device_id, ttl)?;
        let session_hash = hash_session_id(&session_id);
        self.store
            .save_companion_session(
                &session_hash,
                &issued.device_id,
                &issued.csrf_token,
                issued.expires_at,
            )
            .await?;
        Ok(issued)
    }

    fn issue_session_inner(
        &self,
        device_id: &str,
        ttl: ChronoDuration,
    ) -> CoreResult<(IssuedCompanionSession, String)> {
        let session_id = Uuid::new_v4().simple().to_string();
        let csrf_token = format!("csrf-{}", Uuid::new_v4().simple());
        let expires_at = Utc::now() + ttl;
        let signature = self.sign_session_id(&session_id)?;
        let cookie_val = format!("{session_id}.{signature}");

        let mut guard = self
            .sessions
            .lock()
            .map_err(|_| CoreError::Storage("sessions mutex poisoned".into()))?;
        guard.insert(
            session_id.clone(),
            StoredSession {
                device_id: device_id.to_string(),
                csrf_token: csrf_token.clone(),
                expires_at,
            },
        );
        Ok((
            IssuedCompanionSession {
                device_id: device_id.to_string(),
                session_cookie_value: cookie_val,
                csrf_token,
                expires_at,
            },
            session_id,
        ))
    }

    /// Direct LAN HTTP omits `Secure` so browsers can accept the cookie on the local IP.
    pub fn format_set_cookie_header(session: &IssuedCompanionSession, secure: bool) -> String {
        let secure = if secure { "; Secure" } else { "" };
        let max_age = (session.expires_at - Utc::now()).num_seconds().max(0);
        format!(
            "{SESSION_COOKIE_NAME}={}; Path=/; HttpOnly{secure}; SameSite=Strict; Max-Age={max_age}",
            session.session_cookie_value
        )
    }

    /// Immediately invalidates all cached sessions for a revoked device.
    pub fn purge_device_sessions(&self, device_id: &str) {
        if let Ok(mut guard) = self.sessions.lock() {
            guard.retain(|_, s| s.device_id != device_id);
        }
    }

    pub async fn purge_device_sessions_async(&self, device_id: &str) {
        self.purge_device_sessions(device_id);
        let _ = self
            .store
            .delete_companion_sessions_for_device(device_id)
            .await;
    }

    fn sign_session_id(&self, session_id: &str) -> CoreResult<String> {
        let mut mac = HmacSha256::new_from_slice(&self.signing_key)
            .map_err(|_| CoreError::Storage("HMAC key init failed".into()))?;
        mac.update(session_id.as_bytes());
        Ok(URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes()))
    }

    fn parse_signed_session_id(&self, headers: &HeaderMap) -> CoreResult<String> {
        let raw_cookie = headers
            .get(COOKIE)
            .and_then(|v| v.to_str().ok())
            .ok_or_else(|| {
                CoreError::rejected(RejectionCode::Unauthorized, "missing session cookie")
            })?;

        let token = raw_cookie
            .split(';')
            .map(str::trim)
            .find_map(|pair| pair.strip_prefix(&format!("{SESSION_COOKIE_NAME}=")))
            .ok_or_else(|| {
                CoreError::rejected(RejectionCode::Unauthorized, "missing acr_session cookie")
            })?;

        let (session_id, sig) = token.split_once('.').ok_or_else(|| {
            CoreError::rejected(RejectionCode::Unauthorized, "malformed session cookie")
        })?;

        let expected_sig = self.sign_session_id(session_id)?;
        if expected_sig.as_bytes().len() != sig.len()
            || expected_sig.as_bytes().ct_eq(sig.as_bytes()).unwrap_u8() != 1
        {
            return Err(CoreError::rejected(
                RejectionCode::Unauthorized,
                "invalid session cookie signature",
            ));
        }
        Ok(session_id.to_string())
    }

    pub(crate) fn extract_valid_session(&self, headers: &HeaderMap) -> CoreResult<StoredSession> {
        let session_id = self.parse_signed_session_id(headers)?;
        let guard = self
            .sessions
            .lock()
            .map_err(|_| CoreError::Storage("sessions mutex poisoned".into()))?;
        let sess = guard.get(&session_id).cloned().ok_or_else(|| {
            CoreError::rejected(RejectionCode::Unauthorized, "unknown or expired session")
        })?;
        if sess.expires_at < Utc::now() {
            return Err(CoreError::rejected(
                RejectionCode::Unauthorized,
                "session expired",
            ));
        }
        Ok(sess)
    }

    pub(crate) async fn extract_valid_session_async(
        &self,
        headers: &HeaderMap,
    ) -> CoreResult<StoredSession> {
        let session_id = self.parse_signed_session_id(headers)?;
        {
            let guard = self
                .sessions
                .lock()
                .map_err(|_| CoreError::Storage("sessions mutex poisoned".into()))?;
            if let Some(sess) = guard.get(&session_id).cloned() {
                if sess.expires_at < Utc::now() {
                    return Err(CoreError::rejected(
                        RejectionCode::Unauthorized,
                        "session expired",
                    ));
                }
                return Ok(sess);
            }
        }
        let session_hash = hash_session_id(&session_id);
        let persisted = self
            .store
            .load_companion_session(&session_hash)
            .await?
            .ok_or_else(|| {
                CoreError::rejected(RejectionCode::Unauthorized, "unknown or expired session")
            })?;
        if persisted.expires_at < Utc::now() {
            return Err(CoreError::rejected(
                RejectionCode::Unauthorized,
                "session expired",
            ));
        }
        let hydrated = StoredSession {
            device_id: persisted.device_id,
            csrf_token: persisted.csrf_token,
            expires_at: persisted.expires_at,
        };
        if let Ok(mut guard) = self.sessions.lock() {
            guard.insert(session_id, hydrated.clone());
        }
        Ok(hydrated)
    }

    fn verify_cloudflare_access_jwt_if_required(&self, headers: &HeaderMap) -> CoreResult<()> {
        let _ = self.verify_cloudflare_access_jwt_with_expiry(headers)?;
        Ok(())
    }

    fn verify_cloudflare_access_jwt_with_expiry(
        &self,
        headers: &HeaderMap,
    ) -> CoreResult<Option<DateTime<Utc>>> {
        if self.transport_mode != CompanionTransportMode::CloudflareNamedTunnel {
            return Ok(None);
        }
        let expected_aud = self.cloudflare_access_aud.as_deref().ok_or_else(|| {
            CoreError::rejected(
                RejectionCode::Unauthorized,
                "Cloudflare Access audience not configured",
            )
        })?;
        // Fail closed when Cloudflare Named Tunnel mode lacks a cryptographic verifier (P0-06).
        let verifier = self
            .cloudflare_verifier
            .read()
            .map_err(|_| CoreError::Storage("cloudflare verifier lock poisoned".into()))?
            .clone()
            .ok_or_else(|| {
                CoreError::rejected(
                    RejectionCode::Unauthorized,
                    "Cloudflare Access cryptographic JWT verifier is not configured",
                )
            })?;
        let jwt = headers
            .get(CF_ACCESS_JWT_HEADER)
            .and_then(|v| v.to_str().ok())
            .ok_or_else(|| {
                CoreError::rejected(
                    RejectionCode::Unauthorized,
                    "missing Cf-Access-Jwt-Assertion header in Cloudflare Named Tunnel mode",
                )
            })?;
        verifier.verify_jwt_with_expiry(jwt, expected_aud)
    }

    fn check_backoff(&self, client_key: &str) -> CoreResult<()> {
        let guard = self
            .rate_limits
            .lock()
            .map_err(|_| CoreError::Storage("rate limit mutex poisoned".into()))?;
        if let Some(rec) = guard.get(client_key) {
            if Instant::now() < rec.blocked_until {
                return Err(CoreError::rejected(
                    RejectionCode::PolicyDenied,
                    "too many failed authentication attempts; retry after backoff",
                ));
            }
        }
        Ok(())
    }

    fn record_failure(&self, client_key: &str) {
        record_backoff_failure(&self.rate_limits, client_key);
    }

    fn clear_backoff(&self, client_key: &str) {
        if let Ok(mut guard) = self.rate_limits.lock() {
            guard.remove(client_key);
        }
    }
}

fn load_or_create_signing_key(vault: &dyn SecretVault) -> Vec<u8> {
    if let Ok(Some(existing)) = vault.get_secret(VAULT_SESSION_SIGNING_KEY) {
        let bytes = existing.expose_secret().as_bytes();
        if bytes.len() >= 32 {
            return bytes.to_vec();
        }
    }
    let key_seed = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let _ = vault.set_secret(
        VAULT_SESSION_SIGNING_KEY,
        &RedactedSecret::new(key_seed.clone()),
    );
    key_seed.into_bytes()
}

fn hash_session_id(session_id: &str) -> String {
    let digest = Sha256::digest(session_id.as_bytes());
    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

fn record_backoff_failure(
    rate_limits: &Arc<Mutex<HashMap<String, BackoffRecord>>>,
    client_key: &str,
) {
    if let Ok(mut guard) = rate_limits.lock() {
        let now = Instant::now();
        // Bound throttling state with eviction of expired entries (P1-12).
        if guard.len() >= MAX_BACKOFF_ENTRIES && !guard.contains_key(client_key) {
            guard.retain(|_, rec| rec.blocked_until > now);
            if guard.len() >= MAX_BACKOFF_ENTRIES {
                if let Some(oldest_key) = guard
                    .iter()
                    .min_by_key(|(_, rec)| rec.blocked_until)
                    .map(|(k, _)| k.clone())
                {
                    guard.remove(&oldest_key);
                }
            }
        }
        let entry = guard
            .entry(client_key.to_string())
            .or_insert(BackoffRecord {
                failures: 0,
                blocked_until: now,
            });
        entry.failures = entry.failures.saturating_add(1);
        let secs = (1u64 << entry.failures.min(6)).min(60);
        entry.blocked_until = now + Duration::from_secs(secs);
    }
}

#[async_trait]
impl CompanionAuthService for DefaultCompanionAuthService {
    async fn verify_ingress_access(&self, headers: &HeaderMap) -> CoreResult<()> {
        self.verify_cloudflare_access_jwt_if_required(headers)
    }

    async fn authenticate_device(&self, headers: &HeaderMap) -> CoreResult<Principal> {
        self.verify_cloudflare_access_jwt_if_required(headers)?;
        let session = self.extract_valid_session_async(headers).await?;
        let grant = self
            .store
            .get_active_device(&session.device_id)
            .await?
            .ok_or_else(|| {
                CoreError::rejected(
                    RejectionCode::Unauthorized,
                    "Companion device grant has been revoked",
                )
            })?;
        Ok(Principal::RemoteDevice {
            device_id: grant.device_id,
            scopes: grant.scopes,
        })
    }

    async fn verify_mutation_origin_and_csrf(
        &self,
        headers: &HeaderMap,
        expected_origin: &str,
    ) -> CoreResult<()> {
        let origin = headers
            .get(ORIGIN)
            .and_then(|v| v.to_str().ok())
            .ok_or_else(|| {
                CoreError::rejected(RejectionCode::Forbidden, "missing Origin header on POST")
            })?;
        if origin != expected_origin {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                format!("Origin `{origin}` does not match allowed Companion origin"),
            ));
        }

        let session = self.extract_valid_session_async(headers).await?;
        let csrf = headers
            .get(CSRF_HEADER_NAME)
            .and_then(|v| v.to_str().ok())
            .ok_or_else(|| {
                CoreError::rejected(RejectionCode::Forbidden, "missing X-ACR-CSRF header")
            })?;
        if csrf.as_bytes().len() != session.csrf_token.len()
            || csrf
                .as_bytes()
                .ct_eq(session.csrf_token.as_bytes())
                .unwrap_u8()
                != 1
        {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                "invalid CSRF token",
            ));
        }
        Ok(())
    }
}

#[cfg(test)]
mod passphrase_tests {
    use super::*;
    use crate::vault::MemorySecretVault;

    #[tokio::test]
    async fn passphrase_min_length_is_six_chars() {
        let store = SqliteStore::open(std::path::Path::new("unused"), true)
            .await
            .unwrap();
        let vault: Arc<dyn SecretVault> = Arc::new(MemorySecretVault::default());
        let auth = DefaultCompanionAuthService::new(
            store,
            vault,
            CompanionTransportMode::LanHttp,
            None,
        );

        let err = auth.set_passphrase("12345").unwrap_err();
        assert_eq!(err.to_wire_rejection().code, RejectionCode::InvalidInput);

        auth.set_passphrase("123456").unwrap();
        assert!(auth.passphrase_configured().unwrap());
    }
}
