use crate::auth::session::get_user_from_cookie;
use crate::config::Config;
use crate::models::CurrentUserResponse;
use crate::AppState;
use axum::{
    extract::{Query, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Json, Redirect, Response},
};
use axum_extra::extract::cookie::CookieJar;
use serde::Deserialize;
use std::sync::Arc;
use std::time::{Duration, Instant};

/// Rate limit for starting OIDC logins: at most this many `/auth/login`
/// requests per window. Each login inserts an entry into the in-memory
/// `oidc_states` map (TTL-pruned), so without a bound an unauthenticated
/// attacker could fill memory by spamming the endpoint.
const LOGIN_RATE_LIMIT: usize = 600;
const LOGIN_RATE_WINDOW: Duration = Duration::from_secs(60);
/// Hard cap on concurrent pending OIDC states (defense in depth behind the
/// rate limit): start refusing logins when the shared map gets this large.
const MAX_OIDC_STATES: usize = 50_000;

/// Why [`compute_redirect_uri`] refused to build a redirect_uri.
pub enum RedirectUriError {
    /// The request carried no usable `Host` header (malformed HTTP or a
    /// misconfigured reverse proxy).
    MissingHost,
    /// The derived host is not in `[server] trusted_hosts`. Building a
    /// redirect_uri from an attacker-chosen Host header would let a crafted
    /// login state point the OIDC provider at the attacker's own callback
    /// (see the `trusted_hosts` docs in config.rs).
    UntrustedHost(String),
}

/// Derive the OIDC `redirect_uri` from the request the user actually made,
/// because the host (and forwarded scheme/path) they use to reach the app may
/// differ from any single static value (e.g. multiple domains or a LAN IP
/// pointing at the same instance).
///
/// The callback endpoint lives at `{base_url}/auth/callback`; we rebuild that
/// URL using the request's scheme + host so the provider bounces the browser
/// back to the exact origin it came from. The host MUST pass the
/// `[server] trusted_hosts` allowlist (when configured) — anything else
/// returns [`RedirectUriError::UntrustedHost`].
fn compute_redirect_uri(headers: &HeaderMap, config: &Config) -> Result<String, RedirectUriError> {
    // Scheme: trust `X-Forwarded-Proto` (set by a reverse proxy) so HTTPS is
    // honored even though the app itself terminates TLS behind the proxy.
    // Fall back to the session-cookie Secure flag as a proxy for HTTPS.
    let scheme = headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.split(',').next().unwrap_or("").trim())
        .filter(|s| *s == "http" || *s == "https")
        .unwrap_or(if config.server.session_cookie_secure {
            "https"
        } else {
            "http"
        });
    // Host: prefer the proxy-forwarded host, then the request Host header.
    let host = headers
        .get("x-forwarded-host")
        .and_then(|v| v.to_str().ok())
        .or_else(|| headers.get(header::HOST).and_then(|v| v.to_str().ok()))
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let host = match host {
        Some(h) if config.is_trusted_host(h) => h,
        Some(h) => {
            tracing::warn!(
                "OIDC login: rejecting untrusted Host header {:?} (not in [server] trusted_hosts)",
                h
            );
            return Err(RedirectUriError::UntrustedHost(h.to_string()));
        }
        None => return Err(RedirectUriError::MissingHost),
    };
    Ok(format!("{}://{}{}/auth/callback", scheme, host, config.base_url()))
}

#[derive(Deserialize, Debug)]
pub struct CallbackQuery {
    pub code: String,
    pub state: Option<String>,
    pub nonce: Option<String>,
}

/// Escape HTML special characters so untrusted strings (e.g. `Host` headers)
/// can never inject markup or script into server-rendered error pages.
fn html_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

/// Helper: build an HTML error page that shows the error and provides a "back to login" link.
/// `base` is the configured URL prefix (may be empty for domain-root serving).
fn error_page(status: StatusCode, base: &str, title: &str, message: &str) -> Response {
    let title = html_escape(title);
    let message = html_escape(message);
    let base = html_escape(base);
    let body = format!(
        r#"<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Login Error</title>
<style>
  * {{ margin:0; padding:0; box-sizing:border-box; }}
  body {{ font-family: -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;
         background:#f5f5f5; display:flex; align-items:center; justify-content:center;
         min-height:100vh; }}
  .card {{ background:#fff; border-radius:12px; padding:40px; max-width:520px; width:90%;
           box-shadow:0 2px 12px rgba(0,0,0,0.1); text-align:center; }}
  h1 {{ color:#dc2626; font-size:22px; margin-bottom:16px; }}
  .msg {{ color:#4b5563; font-size:15px; line-height:1.6; margin-bottom:24px;
          word-break:break-word; }}
  .detail {{ background:#fef2f2; border:1px solid #fecaca; border-radius:8px;
             padding:16px; margin-bottom:24px; text-align:left;
             font-family:monospace; font-size:13px; color:#991b1b;
             white-space:pre-wrap; word-break:break-all; }}
  a.btn {{ display:inline-block; background:#2563eb; color:#fff; text-decoration:none;
           padding:10px 24px; border-radius:6px; font-size:14px; }}
  a.btn:hover {{ background:#1d4ed8; }}
</style>
</head>
<body>
<div class="card">
  <h1>{title}</h1>
  <div class="msg">{message}</div>
  <div class="detail">Status: {status_code}</div>
  <a class="btn" href="{base}/auth/login">Retry Login</a>
</div>
</body>
</html>"#,
        title = title,
        message = message,
        status_code = status.as_u16(),
        base = base,
    );

    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .body(axum::body::Body::from(body))
        .unwrap()
}

pub async fn login(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    // Derive the redirect_uri from the request URL (host + base path + the
    // callback suffix) rather than trusting any static config, so the user is
    // bounced back to the exact origin they used to start the login. The host
    // must be in `[server] trusted_hosts` when the allowlist is configured.
    let redirect_uri = match compute_redirect_uri(&headers, &state.config) {
        Ok(u) => u,
        Err(RedirectUriError::MissingHost) => {
            tracing::error!("OIDC login: request carried no usable Host header; cannot build redirect_uri");
            return error_page(
                StatusCode::BAD_REQUEST,
                &state.config.base_url(),
                "Missing Host Header",
                "The request did not carry a Host header, so the OIDC redirect \
                 URL could not be determined. This is usually caused by a \
                 misconfigured reverse proxy. Please try logging in again.",
            );
        }
        Err(RedirectUriError::UntrustedHost(host)) => {
            return error_page(
                StatusCode::BAD_REQUEST,
                &state.config.base_url(),
                "Untrusted Host",
                &format!(
                    "This instance only accepts logins through the hosts listed \
                     in its [server] trusted_hosts configuration, and {:?} is not \
                     one of them. Open the application through an allowed address \
                     or ask the administrator to add this host.",
                    host
                ),
            );
        }
    };

    // Rate limit: sliding 60s window over recent login starts. Over the cap
    // we answer 429 instead of minting another pending state.
    {
        let mut recent = state.login_throttle.lock().unwrap();
        let now = Instant::now();
        while recent
            .front()
            .map(|t| now.duration_since(*t) >= LOGIN_RATE_WINDOW)
            .unwrap_or(false)
        {
            recent.pop_front();
        }
        if recent.len() >= LOGIN_RATE_LIMIT {
            tracing::warn!(
                "OIDC login rate limit hit ({} in {}s); rejecting",
                recent.len(),
                LOGIN_RATE_WINDOW.as_secs()
            );
            return error_page(
                StatusCode::TOO_MANY_REQUESTS,
                &state.config.base_url(),
                "Too Many Requests",
                "Too many login attempts. Please wait a minute and try again.",
            );
        }
        recent.push_back(now);
    }

    let (url, csrf_state, nonce, code_verifier) = state.oidc_client.authorize_url(&redirect_uri);

    {
        let mut states = state.oidc_states.lock().unwrap();
        // Prune expired pending states so the map cannot grow without bound
        // (DoS via abandoned logins).
        let now = Instant::now();
        states.retain(|_, p| now.duration_since(p.created) < crate::OIDC_STATE_TTL);
        // Hard cap as defense in depth (even under the rate limit, a burst
        // of legit users behind a shared NAT could fill the map).
        if states.len() >= MAX_OIDC_STATES {
            tracing::warn!(
                "OIDC pending-state map full ({} entries); rejecting login",
                states.len()
            );
            return error_page(
                StatusCode::SERVICE_UNAVAILABLE,
                &state.config.base_url(),
                "Service Busy",
                "Too many concurrent logins. Please try again shortly.",
            );
        }
        states.insert(
            csrf_state,
            crate::OidcPending {
                nonce,
                code_verifier,
                created: now,
                redirect_uri,
            },
        );
    }

    Redirect::to(&url).into_response()
}

pub async fn callback(
    State(state): State<Arc<AppState>>,
    jar: CookieJar,
    Query(query): Query<CallbackQuery>,
) -> Response {
    tracing::debug!(
        "OIDC callback received: code={}..., state={:?}",
        &query.code.chars().take(20).collect::<String>(),
        query.state,
    );

    // Step 1: validate state parameter
    let csrf_secret = match &query.state {
        Some(s) if !s.is_empty() => s.clone(),
        Some(_) | None => {
            tracing::error!(
                "OIDC callback: missing or empty 'state' parameter. \
                 Query: code={}, state={:?}. \
                 This may indicate a CSRF attack or the OIDC provider didn't return the state.",
                query.code,
                query.state,
            );
            return error_page(
                StatusCode::BAD_REQUEST,
                &state.config.base_url(),
                "Missing State Parameter",
                "The OIDC provider did not return a valid state parameter. \
                 This could be due to a misconfigured OIDC provider or a CSRF attack. \
                 Please try logging in again.",
            );
        }
    };

    let now = Instant::now();
    let pending = {
        let mut states = state.oidc_states.lock().unwrap();
        // Prune expired pending states on every callback.
        states.retain(|_, p| now.duration_since(p.created) < crate::OIDC_STATE_TTL);
        states.remove(&csrf_secret)
    };
    let pending = match pending {
        Some(p) if now.duration_since(p.created) < crate::OIDC_STATE_TTL => p,
        _ => {
            let active_count = state.oidc_states.lock().unwrap().len();
            tracing::error!(
                "OIDC callback: state not found/expired for csrf_state={}. \
                 Active stored states: {}.",
                csrf_secret,
                active_count,
            );
            return error_page(
                StatusCode::BAD_REQUEST,
                &state.config.base_url(),
                "Invalid State",
                "The login session has expired or the state token is invalid. \
                 This happens if: \
                 (1) you waited too long after clicking login, \
                 (2) you used the browser's back button, or \
                 (3) a different browser/session initiated the login. \
                 Please try logging in again.",
            );
        }
    };

    // Validate the nonce when the provider echoes it (most do). A nonce that
    // is present but mismatched is always rejected (replay/tamper). Some
    // providers don't return a nonce; those still rely on the CSRF state.
    if let Some(n) = &query.nonce {
        if n != &pending.nonce {
            tracing::error!("OIDC callback: nonce mismatch for state.");
            return error_page(
                StatusCode::BAD_REQUEST,
                &state.config.base_url(),
                "Invalid State",
                "The login session is invalid. Please try logging in again.",
            );
        }
    }

    // Step 2: exchange authorization code for tokens. The ID token is
    // verified inside exchange_code (RS256 signature, iss/aud/exp/nonce),
    // so the nonce we issued at /auth/login is enforced there.
    let user_info = match state
        .oidc_client
        .exchange_code(
            &query.code,
            &pending.nonce,
            &pending.redirect_uri,
            &pending.code_verifier,
        )
        .await
    {
        Ok(info) => {
            tracing::debug!(
                "Token exchange succeeded. sub={}, name={}, email={}",
                info.sub, info.name, info.email,
            );
            info
        }
        Err(e) => {
            tracing::error!("OIDC callback: token exchange failed: {}", e);
            return error_page(
                StatusCode::UNAUTHORIZED,
                &state.config.base_url(),
                "Login Failed",
                "Failed to complete login with the OIDC provider. \
                 This may be caused by: \
                 (1) incorrect client secret, \
                 (2) redirect URI mismatch, \
                 (3) the authorization code has expired, or \
                 (4) the OIDC provider is not properly configured.",
            );
        }
    };

    // Step 3: create or update user in database
    let user = match state
        .db
        .create_user(&user_info.sub, &user_info.name, &user_info.email)
    {
        Ok(u) => {
            tracing::info!(
                "User created/updated: id={}, sub={}, display_name={}, is_admin={}",
                u.id, u.oidc_sub, u.display_name, u.is_admin,
            );
            u
        }
        Err(e) => {
            tracing::error!(
                "OIDC callback: failed to create/update user in DB. sub={}, error={}",
                user_info.sub, e,
            );
            return error_page(
                StatusCode::INTERNAL_SERVER_ERROR,
                &state.config.base_url(),
                "Database Error",
                "Failed to save user information to the database. \
                 Please try again or contact the administrator.",
            );
        }
    };

    // Step 3.5: auto-join groups whose names match the provider's `role`
    // claim(s) (if any). The claim may contain multiple roles separated by
    // commas; each role is matched against existing groups in order. This
    // lets an admin pre-create groups named after roles (e.g. "ops", "staff")
    // and have every SSO user carrying those roles become a member
    // automatically. Only adds the user to groups; it never removes the user
    // from any group.
    for role in &user_info.roles {
        match state.db.get_group_by_name(role) {
            Ok(Some(group)) => {
                if let Err(e) = state.db.add_user_to_group(user.id, group.id) {
                    tracing::warn!(
                        "OIDC callback: failed to add user {} to group {} ({}) from role claim: {}",
                        user.id, group.id, group.name, e,
                    );
                } else {
                    tracing::info!(
                        "OIDC callback: auto-joined user {} to group {} ({}) from role claim",
                        user.id, group.id, group.name,
                    );
                }
            }
            Ok(None) => {
                tracing::debug!(
                    "OIDC callback: role claim '{}' does not match any existing group; skipping.",
                    role,
                );
            }
            Err(e) => {
                tracing::warn!(
                    "OIDC callback: failed to look up group by role claim '{}': {}",
                    role, e,
                );
            }
        }
    }

    // Step 4: create session
    let new_jar = match state
        .session_manager
        .set_session(jar, &state.db, user.id, state.secure_cookies)
    {
        Ok(j) => {
            j
        }
        Err(e) => {
            tracing::error!(
                "OIDC callback: failed to create session. user_id={}, error={}",
                user.id, e,
            );
            return error_page(
                StatusCode::INTERNAL_SERVER_ERROR,
                &state.config.base_url(),
                "Session Error",
                "Failed to create a login session. Please try again.",
            );
        }
    };

    // Step 5: build redirect response with session cookie. Land the browser on
    // the app home (respecting the configured URL prefix, if any).
    crate::audit::record(
        &state.db,
        &user,
        crate::audit::actions::LOGIN,
        "",
        &format!("email={}", user_info.email),
    );

    (new_jar, Redirect::to(&state.config.redirect_after_auth())).into_response()
}
pub async fn logout(
    State(state): State<Arc<AppState>>,
    jar: CookieJar,
) -> impl IntoResponse {
    let session_id = jar
        .get(crate::auth::session::SESSION_COOKIE)
        .map(|c| c.value().to_string())
        .unwrap_or_default();

    tracing::info!("Logout: deleting session_id={}", session_id);

    // Resolve the acting user BEFORE the session row disappears so the audit
    // entry can name them.
    if let Ok(Some(user)) = state.db.get_session_user(&session_id) {
        crate::audit::record(&state.db, &user, crate::audit::actions::LOGOUT, "", "");
    }

    let jar = state
        .session_manager
        .remove_session(jar, &state.db, &session_id);

    (jar, Redirect::to(&state.config.redirect_after_auth())).into_response()
}

pub async fn me(
    State(state): State<Arc<AppState>>,
    jar: CookieJar,
) -> Result<Json<CurrentUserResponse>, StatusCode> {
    let user = get_user_from_cookie(&jar, &state.db).await?;
    Ok(Json(CurrentUserResponse {
        user: user.map(|u| crate::models::UserInfo {
            id: u.id,
            display_name: u.display_name,
            email: u.email,
            is_admin: u.is_admin == 1,
        }),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn error_page_escapes_html_injection() {
        let resp = error_page(
            StatusCode::BAD_REQUEST,
            "/app\" onclick=\"x",
            "Bad <Host>",
            "Host <script>alert('xss')</script> rejected",
        );
        let bytes = axum::body::to_bytes(resp.into_body(), 16 * 1024)
            .await
            .unwrap();
        let html = String::from_utf8(bytes.to_vec()).unwrap();
        assert!(!html.contains("<script>"));
        assert!(html.contains("&lt;script&gt;alert(&#39;xss&#39;)&lt;/script&gt;"));
        assert!(html.contains("&lt;Host&gt;"));
        assert!(html.contains("/app&quot; onclick=&quot;x/auth/login"));
    }
}