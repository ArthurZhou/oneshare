//! Frontend static asset serving.
//!
//! Mirrors the zline_sso strategy:
//!   - **Debug** builds serve the loose `./frontend` directory from disk so
//!     edits show up instantly (no rebuild needed), with strong ETags,
//!     `Vary: Accept-Encoding`, and conditional `If-None-Match` -> `304`.
//!   - **Release** builds serve the *minified* assets built by Vite
//!     (`cd frontend && pnpm build`, which writes to `../static`) and embedded
//!     into the binary via `include_str!`/`include_bytes!`. There is no loose
//!     webpage to ship alongside the release binary.
//!
//! Caching policy:
//!   - `index.html` (both `/` and `/s/{token}/`) is served with
//!     `Cache-Control: no-cache`, strong `ETag`, and `Vary: Accept-Encoding` so
//!     browsers always revalidate and immediately pick up new `?v=` asset URLs
//!     on upgrade (returning `304 Not Modified` when unchanged).
//!   - Versioned JS/CSS/WASM assets (matching `?v=<current_version>` or
//!     content-hashed filenames like `app-<8+hex>.js`) are served with
//!     `Cache-Control: public, max-age=31536000, immutable`, strong `ETag`, and
//!     `Vary: Accept-Encoding`.
//!   - Unversioned / non-hashed static assets (or mismatched `?v=`) are served
//!     with `Cache-Control: public, no-cache`, strong `ETag`, and
//!     `Vary: Accept-Encoding` so they revalidate cleanly with `304`.
//!
//! The dynamic `/config.js` bootstrap route lives in `api::config_js` and is
//! registered as a real route (before the fallback), so it is not embedded.

use axum::body::{Body, Bytes};
use axum::http::{header, HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Router;
use sha2::{Digest, Sha256};

pub const CACHE_CONTROL_HTML: &str = "no-cache";
pub const CACHE_CONTROL_IMMUTABLE: &str = "public, max-age=31536000, immutable";
pub const CACHE_CONTROL_REVALIDATE: &str = "public, no-cache";
pub const VARY_ACCEPT_ENCODING: &str = "Accept-Encoding";

/// Router used as the frontend fallback (`fallback_service`).
pub fn frontend_router() -> Router {
    #[cfg(debug_assertions)]
    {
        Router::new().fallback(disk_serve)
    }

    #[cfg(not(debug_assertions))]
    {
        Router::new().fallback(embedded_serve)
    }
}

/// Serve the frontend `index.html` directly.
///
/// Used by public share links (`/s/{token}/`): instead of a bespoke share
/// page, receivers get the REAL application UI, which boots in "share mode"
/// and treats the shared content as a temporary virtual root.
pub async fn serve_index(method: Method, headers: HeaderMap) -> Response {
    #[cfg(debug_assertions)]
    {
        match tokio::fs::read("./frontend/index.html").await {
            Ok(bytes) => {
                let etag = strong_etag(&bytes);
                build_static_response(
                    &method,
                    &headers,
                    Bytes::from(bytes),
                    "text/html; charset=utf-8",
                    &etag,
                    CACHE_CONTROL_HTML,
                )
            }
            Err(e) => {
                tracing::error!("Failed to read ./frontend/index.html: {}", e);
                (StatusCode::INTERNAL_SERVER_ERROR, "frontend missing").into_response()
            }
        }
    }

    #[cfg(not(debug_assertions))]
    {
        let Some(asset) = asset_for("/index.html") else {
            return (StatusCode::INTERNAL_SERVER_ERROR, "frontend missing").into_response();
        };
        build_static_response(
            &method,
            &headers,
            asset.body.clone(),
            asset.content_type,
            &asset.etag,
            CACHE_CONTROL_HTML,
        )
    }
}

/// Compute a strong quoted SHA-256 ETag for `bytes`.
fn strong_etag(bytes: &[u8]) -> String {
    format!("\"{:x}\"", Sha256::digest(bytes))
}

/// RFC 9110 §13.1.2 `If-None-Match` evaluation using weak comparison.
///
/// Handles `*`, weak ETags (`W/"..."`), and comma-separated lists of ETags
/// (`"a", W/"b", "c"`).
pub(crate) fn etag_matches_if_none_match(if_none_match: &str, etag: &str) -> bool {
    let trimmed = if_none_match.trim();
    if trimmed == "*" {
        return true;
    }
    let target = strip_weak_prefix(etag.trim());
    for candidate in split_etag_list(trimmed) {
        let cand = strip_weak_prefix(candidate.trim());
        if !cand.is_empty() && cand == target {
            return true;
        }
    }
    false
}

fn strip_weak_prefix(tag: &str) -> &str {
    tag.strip_prefix("W/").unwrap_or(tag)
}

/// Split an `If-None-Match` header value on commas outside quoted strings.
fn split_etag_list(s: &str) -> Vec<&str> {
    let mut parts = Vec::new();
    let mut in_quotes = false;
    let mut start = 0;
    for (i, ch) in s.char_indices() {
        match ch {
            '"' => in_quotes = !in_quotes,
            ',' if !in_quotes => {
                parts.push(&s[start..i]);
                start = i + 1;
            }
            _ => {}
        }
    }
    parts.push(&s[start..]);
    parts
}

/// True when the query string contains `v=<expected_version>` (and
/// `expected_version` is non-empty).
pub(crate) fn has_matching_version_query(query: Option<&str>, expected_version: &str) -> bool {
    if expected_version.is_empty() {
        return false;
    }
    let Some(q) = query else {
        return false;
    };
    q.split('&')
        .any(|pair| pair.split_once('=') == Some(("v", expected_version)))
}

/// True when the filename carries a content-hash segment before its extension
/// (e.g. `main-a1b2c3d4.css`, `app.0123456789abcdef.js`, `lib-deadbeef.wasm`).
pub(crate) fn is_content_hashed_path(path: &str) -> bool {
    let leaf = path.rsplit('/').next().unwrap_or("");
    let Some((stem, ext)) = leaf.rsplit_once('.') else {
        return false;
    };
    let is_asset_ext = matches!(
        ext.to_ascii_lowercase().as_str(),
        "js" | "mjs" | "css" | "wasm" | "woff2" | "woff" | "svg" | "png" | "jpg" | "jpeg" | "webp" | "ico"
    );
    if !is_asset_ext {
        return false;
    }
    let hash_part = stem
        .rsplit_once(['-', '.'])
        .map(|(_, h)| h)
        .unwrap_or("");
    hash_part.len() >= 8 && hash_part.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Choose the `Cache-Control` header for a static asset request.
pub(crate) fn cache_control_for(
    path: &str,
    query: Option<&str>,
    is_html: bool,
    expected_version: &str,
) -> &'static str {
    if is_html || path == "/" || path.ends_with(".html") || path.ends_with(".htm") {
        CACHE_CONTROL_HTML
    } else if is_content_hashed_path(path) || has_matching_version_query(query, expected_version) {
        CACHE_CONTROL_IMMUTABLE
    } else {
        CACHE_CONTROL_REVALIDATE
    }
}

/// Build a static-asset HTTP response with `Cache-Control`, strong `ETag`,
/// `Vary: Accept-Encoding`, `HEAD` support, and RFC-compliant `304 Not Modified`.
fn build_static_response(
    method: &Method,
    headers: &HeaderMap,
    body: Bytes,
    content_type: &str,
    etag: &str,
    cache_control: &'static str,
) -> Response {
    if *method != Method::GET && *method != Method::HEAD {
        return (
            StatusCode::METHOD_NOT_ALLOWED,
            [(header::ALLOW, "GET, HEAD")],
            Body::empty(),
        )
            .into_response();
    }

    if headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|inm| etag_matches_if_none_match(inm, etag))
    {
        return (
            StatusCode::NOT_MODIFIED,
            [
                (header::ETAG, etag),
                (header::CACHE_CONTROL, cache_control),
                (header::VARY, VARY_ACCEPT_ENCODING),
            ],
            Body::empty(),
        )
            .into_response();
    }

    let len = body.len().to_string();
    let resp_body = if *method == Method::HEAD {
        Body::empty()
    } else {
        Body::from(body)
    };

    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CONTENT_LENGTH, len)
        .header(header::CACHE_CONTROL, cache_control)
        .header(header::ETAG, etag)
        .header(header::VARY, VARY_ACCEPT_ENCODING)
        .body(resp_body)
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

/// Determine a `Content-Type` header (including `charset=utf-8` for text/JS).
#[cfg(debug_assertions)]
fn content_type_for_path(path: &str) -> String {
    if path.ends_with(".wasm") {
        return "application/wasm".to_string();
    }
    if path.ends_with(".js") || path.ends_with(".mjs") {
        return "application/javascript; charset=utf-8".to_string();
    }
    if path.ends_with(".css") {
        return "text/css; charset=utf-8".to_string();
    }
    if path.ends_with(".html") || path.ends_with(".htm") {
        return "text/html; charset=utf-8".to_string();
    }
    let mime = mime_guess::from_path(path)
        .first_or_octet_stream()
        .to_string();
    if mime.starts_with("text/") || mime == "application/json" || mime == "image/svg+xml" {
        format!("{mime}; charset=utf-8")
    } else {
        mime
    }
}

/// Debug-mode handler: serve loose files from `./frontend` with strong ETags,
/// `Vary: Accept-Encoding`, proper `Cache-Control`, and `304 Not Modified`.
#[cfg(debug_assertions)]
async fn disk_serve(method: Method, uri: Uri, headers: HeaderMap) -> Response {
    if method != Method::GET && method != Method::HEAD {
        return (
            StatusCode::METHOD_NOT_ALLOWED,
            [(header::ALLOW, "GET, HEAD")],
            Body::empty(),
        )
            .into_response();
    }

    let raw_path = uri.path();
    let rel = match crate::acl::sanitize_path(raw_path) {
        Some(p) if p.is_empty() => "index.html".to_string(),
        Some(p) => p,
        None => return (StatusCode::NOT_FOUND, "Not found").into_response(),
    };

    let root = std::path::Path::new("./frontend");
    if crate::api::files::ensure_no_symlink(root, &rel).is_err() {
        return (StatusCode::NOT_FOUND, "Not found").into_response();
    }
    let mut full = root.join(&rel);
    let mut effective_rel = rel.clone();
    if let Ok(md) = tokio::fs::metadata(&full).await {
        if md.is_dir() {
            effective_rel = format!("{rel}/index.html");
            if crate::api::files::ensure_no_symlink(root, &effective_rel).is_err() {
                return (StatusCode::NOT_FOUND, "Not found").into_response();
            }
            full = root.join(&effective_rel);
        }
    }

    let bytes = match tokio::fs::read(&full).await {
        Ok(b) => b,
        Err(_) => return (StatusCode::NOT_FOUND, "Not found").into_response(),
    };

    let is_html = effective_rel.ends_with(".html") || effective_rel.ends_with(".htm");
    let etag = strong_etag(&bytes);
    let content_type = content_type_for_path(&effective_rel);
    let cache_control = cache_control_for(raw_path, uri.query(), is_html, static_version());

    build_static_response(
        &method,
        &headers,
        Bytes::from(bytes),
        &content_type,
        &etag,
        cache_control,
    )
}

/// Content-hash of the entire embedded frontend bundle. Stable for a given
/// binary and changes whenever any embedded asset changes, so it can be used
/// as a cache-busting version (`?v=…`) on asset URLs that are served with
/// long-lived `immutable` cache headers. This is what keeps those long cache
/// lives safe across upgrades: a new binary hashes differently, so the served
/// `index.html` (which is never cached) references fresh `?v=` URLs and the
/// browser never reuses a stale JS/CSS/wasm.
#[cfg(not(debug_assertions))]
pub fn static_version() -> &'static str {
    use std::sync::OnceLock;
    static V: OnceLock<String> = OnceLock::new();
    V.get_or_init(|| {
        let mut h = Sha256::new();
        for bytes in [
            INDEX_HTML.as_bytes(),
            STYLE_CSS.as_bytes(),
            API_JS.as_bytes(),
            ICONS_JS.as_bytes(),
            AUTH_JS.as_bytes(),
            LIBFW_JS.as_bytes(),
            FILE_EXPLORER_JS.as_bytes(),
            ADMIN_JS.as_bytes(),
            APP_JS.as_bytes(),
            VENDOR_LIBFW_JS.as_bytes(),
            VENDOR_LIBFW_WASM,
        ] {
            h.update(bytes);
        }
        format!("{:x}", h.finalize())
    })
}

/// Debug builds serve the loose `./frontend` from disk; no bundle version.
#[cfg(debug_assertions)]
pub fn static_version() -> &'static str {
    ""
}

/// Append `?v=<bundle version>` to every local asset reference in the served
/// `index.html`, so the long-lived `immutable` cache lives are keyed per
/// build. Only the known asset URLs are rewritten; `config.js` and the
/// `auth/login` route are left untouched (config.js is dynamic and never
/// cached).
#[cfg(not(debug_assertions))]
fn versioned_html(html: &str) -> String {
    let v = static_version();
    let mut out = html.to_string();
    for path in [
        "js/api.js",
        "js/icons.js",
        "js/auth.js",
        "js/libfw.js",
        "js/file-explorer.js",
        "js/admin.js",
        "js/app.js",
        "vendor/libfw-client.js",
        "./css/main.css",
    ] {
        out = out.replace(path, &format!("{path}?v={v}"));
    }
    out
}

/// One embedded asset, with its exact served body (zero-copy for the statics,
/// owned for the version-rewritten HTML), content type and strong ETag.
#[cfg(not(debug_assertions))]
struct EmbeddedAsset {
    body: Bytes,
    etag: String,
    content_type: &'static str,
    html: bool,
}

/// Look up an embedded asset by request path, computed lazily once per
/// process (the ETag and versioned HTML never change for a given binary).
#[cfg(not(debug_assertions))]
fn asset_for(path: &str) -> Option<&'static EmbeddedAsset> {
    use std::collections::HashMap;
    use std::sync::OnceLock;
    static ASSETS: OnceLock<HashMap<&'static str, EmbeddedAsset>> = OnceLock::new();
    let map = ASSETS.get_or_init(|| {
        let mut m = HashMap::new();
        let mut push = |path: &'static str,
                        bytes: &'static [u8],
                        content_type: &'static str,
                        html: bool| {
            let body = if html {
                Bytes::from(
                    versioned_html(std::str::from_utf8(bytes).unwrap_or_default()).into_bytes(),
                )
            } else {
                Bytes::from_static(bytes)
            };
            let etag = strong_etag(&body);
            m.insert(
                path,
                EmbeddedAsset {
                    body,
                    etag,
                    content_type,
                    html,
                },
            );
        };
        push("/", INDEX_HTML.as_bytes(), "text/html; charset=utf-8", true);
        push("/index.html", INDEX_HTML.as_bytes(), "text/html; charset=utf-8", true);
        push("/css/main.css", STYLE_CSS.as_bytes(), "text/css; charset=utf-8", false);
        push("/js/api.js", API_JS.as_bytes(), "application/javascript; charset=utf-8", false);
        push("/js/icons.js", ICONS_JS.as_bytes(), "application/javascript; charset=utf-8", false);
        push("/js/auth.js", AUTH_JS.as_bytes(), "application/javascript; charset=utf-8", false);
        push("/js/libfw.js", LIBFW_JS.as_bytes(), "application/javascript; charset=utf-8", false);
        push(
            "/js/file-explorer.js",
            FILE_EXPLORER_JS.as_bytes(),
            "application/javascript; charset=utf-8",
            false,
        );
        push("/js/admin.js", ADMIN_JS.as_bytes(), "application/javascript; charset=utf-8", false);
        push("/js/app.js", APP_JS.as_bytes(), "application/javascript; charset=utf-8", false);
        push(
            "/vendor/libfw-client.js",
            VENDOR_LIBFW_JS.as_bytes(),
            "application/javascript; charset=utf-8",
            false,
        );
        push(
            "/vendor/libfw_client_bg.wasm",
            VENDOR_LIBFW_WASM,
            "application/wasm",
            false,
        );
        m
    });
    map.get(path)
}

/// Serves one of the minified, compile-time-embedded frontend assets.
#[cfg(not(debug_assertions))]
async fn embedded_serve(method: Method, uri: Uri, headers: HeaderMap) -> Response {
    let Some(asset) = asset_for(uri.path()) else {
        return (StatusCode::NOT_FOUND, "Not found").into_response();
    };

    let cache_control = cache_control_for(uri.path(), uri.query(), asset.html, static_version());
    build_static_response(
        &method,
        &headers,
        asset.body.clone(),
        asset.content_type,
        &asset.etag,
        cache_control,
    )
}

// Release-only: minified assets produced by `cd frontend && pnpm build` into
// ../static. cargo tracks `include_str!`/`include_bytes!` files and rebuilds
// when they change.
#[cfg(not(debug_assertions))]
static INDEX_HTML: &str = include_str!("../static/index.html");
#[cfg(not(debug_assertions))]
static STYLE_CSS: &str = include_str!("../static/css/main.css");
#[cfg(not(debug_assertions))]
static API_JS: &str = include_str!("../static/js/api.js");
#[cfg(not(debug_assertions))]
static ICONS_JS: &str = include_str!("../static/js/icons.js");
#[cfg(not(debug_assertions))]
static AUTH_JS: &str = include_str!("../static/js/auth.js");
#[cfg(not(debug_assertions))]
static LIBFW_JS: &str = include_str!("../static/js/libfw.js");
#[cfg(not(debug_assertions))]
static FILE_EXPLORER_JS: &str = include_str!("../static/js/file-explorer.js");
#[cfg(not(debug_assertions))]
static ADMIN_JS: &str = include_str!("../static/js/admin.js");
#[cfg(not(debug_assertions))]
static APP_JS: &str = include_str!("../static/js/app.js");
#[cfg(not(debug_assertions))]
static VENDOR_LIBFW_JS: &str = include_str!("../static/vendor/libfw-client.js");
#[cfg(not(debug_assertions))]
static VENDOR_LIBFW_WASM: &[u8] = include_bytes!("../static/vendor/libfw_client_bg.wasm");

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn etag_matching_handles_weak_lists_and_wildcard() {
        let etag = "\"abc123\"";
        assert!(etag_matches_if_none_match("\"abc123\"", etag));
        assert!(etag_matches_if_none_match("W/\"abc123\"", etag));
        assert!(etag_matches_if_none_match("\"other\", W/\"abc123\", \"more\"", etag));
        assert!(etag_matches_if_none_match("*", etag));
        assert!(!etag_matches_if_none_match("\"xyz\"", etag));
        assert!(!etag_matches_if_none_match("", etag));
    }

    #[test]
    fn cache_control_distinguishes_html_versioned_hashed_and_unhashed() {
        let ver = "deadbeef01234567";
        // HTML is always no-cache (even if a query string is present).
        assert_eq!(cache_control_for("/", None, true, ver), CACHE_CONTROL_HTML);
        assert_eq!(
            cache_control_for("/index.html", Some("v=deadbeef01234567"), true, ver),
            CACHE_CONTROL_HTML
        );

        // Versioned JS/CSS/WASM matching current version -> immutable.
        assert_eq!(
            cache_control_for("/js/app.js", Some("v=deadbeef01234567"), false, ver),
            CACHE_CONTROL_IMMUTABLE
        );
        assert_eq!(
            cache_control_for(
                "/vendor/libfw_client_bg.wasm",
                Some("foo=1&v=deadbeef01234567"),
                false,
                ver
            ),
            CACHE_CONTROL_IMMUTABLE
        );

        // Content-hashed filenames -> immutable even without ?v=.
        assert_eq!(
            cache_control_for("/assets/main-a1b2c3d4.css", None, false, ""),
            CACHE_CONTROL_IMMUTABLE
        );
        assert_eq!(
            cache_control_for("/js/app.0123456789abcdef.js", None, false, ""),
            CACHE_CONTROL_IMMUTABLE
        );

        // Unversioned or mismatched ?v= -> revalidate with ETag, never immutable.
        assert_eq!(
            cache_control_for("/js/app.js", None, false, ver),
            CACHE_CONTROL_REVALIDATE
        );
        assert_eq!(
            cache_control_for("/js/app.js", Some("v=oldversion"), false, ver),
            CACHE_CONTROL_REVALIDATE
        );
        assert_eq!(
            cache_control_for("/css/main.css", Some("v=anything"), false, ""),
            CACHE_CONTROL_REVALIDATE
        );
    }

    #[test]
    fn build_static_response_returns_304_with_required_headers() {
        let body = Bytes::from_static(b"console.log(1);");
        let etag = strong_etag(&body);

        // Initial GET -> 200 with ETag, Cache-Control, Vary, Content-Length.
        let resp = build_static_response(
            &Method::GET,
            &HeaderMap::new(),
            body.clone(),
            "application/javascript; charset=utf-8",
            &etag,
            CACHE_CONTROL_IMMUTABLE,
        );
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(resp.headers().get(header::ETAG).unwrap(), etag.as_str());
        assert_eq!(
            resp.headers().get(header::CACHE_CONTROL).unwrap(),
            CACHE_CONTROL_IMMUTABLE
        );
        assert_eq!(
            resp.headers().get(header::VARY).unwrap(),
            VARY_ACCEPT_ENCODING
        );
        assert_eq!(resp.headers().get(header::CONTENT_LENGTH).unwrap(), "15");

        // Conditional GET with matching weak ETag in list -> 304 preserving headers.
        let mut req_headers = HeaderMap::new();
        req_headers.insert(
            header::IF_NONE_MATCH,
            format!("\"other\", W/{etag}").parse().unwrap(),
        );
        let not_mod = build_static_response(
            &Method::GET,
            &req_headers,
            body.clone(),
            "application/javascript; charset=utf-8",
            &etag,
            CACHE_CONTROL_IMMUTABLE,
        );
        assert_eq!(not_mod.status(), StatusCode::NOT_MODIFIED);
        assert_eq!(not_mod.headers().get(header::ETAG).unwrap(), etag.as_str());
        assert_eq!(
            not_mod.headers().get(header::CACHE_CONTROL).unwrap(),
            CACHE_CONTROL_IMMUTABLE
        );
        assert_eq!(
            not_mod.headers().get(header::VARY).unwrap(),
            VARY_ACCEPT_ENCODING
        );

        // Non-GET/HEAD -> 405 Method Not Allowed.
        let bad_method = build_static_response(
            &Method::POST,
            &HeaderMap::new(),
            body,
            "application/javascript; charset=utf-8",
            &etag,
            CACHE_CONTROL_IMMUTABLE,
        );
        assert_eq!(bad_method.status(), StatusCode::METHOD_NOT_ALLOWED);
    }
}
