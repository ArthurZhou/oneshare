use crate::auth::session::get_user_from_cookie;
use crate::AppState;
use axum::{
    extract::{Json, Path, Query, State},
    http::StatusCode,
};
use axum_extra::extract::cookie::CookieJar;
use std::collections::HashMap;
use std::sync::Arc;

use crate::audit::{self, actions};
use crate::models::{
    AclCheckQuery, AclCheckResponse, AclMatchedRule, TrashDeleteRequest, TrashEntry,
    TrashListResponse, TrashRestoreRequest, UpdateGroupRequest,
};

// ── Groups ──

pub async fn list_groups(
    State(state): State<Arc<AppState>>,
    jar: CookieJar,
) -> Result<Json<serde_json::Value>, StatusCode> {
    let user = get_user_from_cookie(&jar, &state.db)
        .await?
        .ok_or(StatusCode::UNAUTHORIZED)?;
    if user.is_admin != 1 {
        return Err(StatusCode::FORBIDDEN);
    }
    let groups = state.db.list_groups().map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(Json(serde_json::to_value(groups).unwrap()))
}

pub async fn create_group(
    State(state): State<Arc<AppState>>,
    jar: CookieJar,
    Json(body): Json<crate::models::CreateGroupRequest>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    let user = get_user_from_cookie(&jar, &state.db)
        .await?
        .ok_or(StatusCode::UNAUTHORIZED)?;
    if user.is_admin != 1 {
        return Err(StatusCode::FORBIDDEN);
    }
    let group = state
        .db
        .create_group(&body.name, &body.description.unwrap_or_default())
        .map_err(|e| {
            tracing::error!("Create group error: {}", e);
            StatusCode::INTERNAL_SERVER_ERROR
        })?;
    audit::record(
        &state.db,
        &user,
        actions::GROUP_CREATE,
        "",
        &format!("group={}", group.name),
    );
    Ok(Json(serde_json::to_value(group).unwrap()))
}

pub async fn update_group(
    State(state): State<Arc<AppState>>,
    jar: CookieJar,
    Path(group_id): Path<i64>,
    Json(body): Json<UpdateGroupRequest>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    let user = get_user_from_cookie(&jar, &state.db)
        .await?
        .ok_or(StatusCode::UNAUTHORIZED)?;
    if user.is_admin != 1 {
        return Err(StatusCode::FORBIDDEN);
    }
    let name = body.name.trim();
    if name.is_empty() {
        return Err(StatusCode::BAD_REQUEST);
    }
    let existing = state
        .db
        .get_group_by_id(group_id)
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .ok_or(StatusCode::NOT_FOUND)?;

    let existing_is_reserved = existing.name == crate::db::Database::DEFAULT_GROUP_NAME
        || existing.name == crate::db::Database::GUEST_GROUP_NAME;
    let new_is_reserved = name == crate::db::Database::DEFAULT_GROUP_NAME
        || name == crate::db::Database::GUEST_GROUP_NAME;
    if existing_is_reserved && name != existing.name {
        return Err(StatusCode::BAD_REQUEST);
    }
    if !existing_is_reserved && new_is_reserved {
        return Err(StatusCode::BAD_REQUEST);
    }

    let description = body.description.as_deref().unwrap_or("").trim();
    let updated = state
        .db
        .update_group(group_id, name, description)
        .map_err(|e| match &e {
            rusqlite::Error::SqliteFailure(err, msg)
                if err.code == rusqlite::ErrorCode::ConstraintViolation
                    || msg.as_deref().is_some_and(|m| m.contains("UNIQUE")) =>
            {
                StatusCode::CONFLICT
            }
            _ => {
                tracing::error!("Update group error: {}", e);
                StatusCode::INTERNAL_SERVER_ERROR
            }
        })?
        .ok_or(StatusCode::NOT_FOUND)?;

    audit::record(
        &state.db,
        &user,
        actions::GROUP_UPDATE,
        "",
        &format!("group={} -> {}", existing.name, updated.name),
    );
    Ok(Json(serde_json::to_value(updated).unwrap()))
}

pub async fn delete_group(
    State(state): State<Arc<AppState>>,
    jar: CookieJar,
    Path(group_id): Path<i64>,
) -> Result<StatusCode, StatusCode> {
    let user = get_user_from_cookie(&jar, &state.db)
        .await?
        .ok_or(StatusCode::UNAUTHORIZED)?;
    if user.is_admin != 1 {
        return Err(StatusCode::FORBIDDEN);
    }
    // The reserved `default` and `guest` groups cannot be deleted: they are
    // what grant permissions to users not assigned to any explicit group and
    // to unauthenticated visitors respectively.
    let group = state
        .db
        .get_group_by_id(group_id)
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    if let Some(g) = &group {
        if g.name == crate::db::Database::DEFAULT_GROUP_NAME
            || g.name == crate::db::Database::GUEST_GROUP_NAME
        {
            return Err(StatusCode::BAD_REQUEST);
        }
    }
    state
        .db
        .delete_group(group_id)
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    audit::record(
        &state.db,
        &user,
        actions::GROUP_DELETE,
        "",
        &format!(
            "group={}",
            group
                .map(|g| g.name)
                .unwrap_or_else(|| format!("#{group_id}"))
        ),
    );
    Ok(StatusCode::OK)
}

pub async fn list_group_members(
    State(state): State<Arc<AppState>>,
    jar: CookieJar,
    Path(group_id): Path<i64>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    let user = get_user_from_cookie(&jar, &state.db)
        .await?
        .ok_or(StatusCode::UNAUTHORIZED)?;
    if user.is_admin != 1 {
        return Err(StatusCode::FORBIDDEN);
    }
    let members = state
        .db
        .list_group_members(group_id)
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(Json(serde_json::to_value(members).unwrap()))
}

pub async fn add_user_to_group(
    State(state): State<Arc<AppState>>,
    jar: CookieJar,
    Json(body): Json<crate::models::AddUserToGroupRequest>,
) -> Result<StatusCode, StatusCode> {
    let u = get_user_from_cookie(&jar, &state.db)
        .await?
        .ok_or(StatusCode::UNAUTHORIZED)?;
    if u.is_admin != 1 {
        return Err(StatusCode::FORBIDDEN);
    }
    // The reserved `default` and `guest` groups have their members derived
    // automatically (unassigned users and unauthenticated visitors) and so
    // must not have their membership edited by hand.
    if is_reserved_group(&state, body.group_id) {
        return Err(StatusCode::BAD_REQUEST);
    }
    state
        .db
        .add_user_to_group(body.user_id, body.group_id)
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    audit::record(
        &state.db,
        &u,
        actions::GROUP_MEMBER_ADD,
        "",
        &member_change_detail(&state.db, body.user_id, body.group_id),
    );
    Ok(StatusCode::OK)
}

pub async fn remove_user_from_group(
    State(state): State<Arc<AppState>>,
    jar: CookieJar,
    Json(body): Json<crate::models::AddUserToGroupRequest>,
) -> Result<StatusCode, StatusCode> {
    let u = get_user_from_cookie(&jar, &state.db)
        .await?
        .ok_or(StatusCode::UNAUTHORIZED)?;
    if u.is_admin != 1 {
        return Err(StatusCode::FORBIDDEN);
    }
    if is_reserved_group(&state, body.group_id) {
        return Err(StatusCode::BAD_REQUEST);
    }
    state
        .db
        .remove_user_from_group(body.user_id, body.group_id)
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    audit::record(
        &state.db,
        &u,
        actions::GROUP_MEMBER_REMOVE,
        "",
        &member_change_detail(&state.db, body.user_id, body.group_id),
    );
    Ok(StatusCode::OK)
}

/// Human-readable `"user -> group"` pair for membership audit details.
/// Falls back to `#id` when the referenced row has already disappeared.
fn member_change_detail(db: &crate::db::Database, user_id: i64, group_id: i64) -> String {
    let uname = db
        .get_user_by_id(user_id)
        .ok()
        .flatten()
        .map(|u| u.display_name)
        .unwrap_or_else(|| format!("#{user_id}"));
    let gname = db
        .get_group_by_id(group_id)
        .ok()
        .flatten()
        .map(|g| g.name)
        .unwrap_or_else(|| format!("#{group_id}"));
    format!("{uname} -> {gname}")
}

/// True if `group_id` refers to one of the reserved `default`/`guest` groups,
/// whose membership is managed automatically and cannot be edited by admins.
fn is_reserved_group(state: &AppState, group_id: i64) -> bool {
    match state.db.get_group_by_id(group_id) {
        Ok(Some(g)) => {
            g.name == crate::db::Database::DEFAULT_GROUP_NAME
                || g.name == crate::db::Database::GUEST_GROUP_NAME
        }
        _ => false,
    }
}

// ── Users ──

pub async fn list_users(
    State(state): State<Arc<AppState>>,
    jar: CookieJar,
) -> Result<Json<serde_json::Value>, StatusCode> {
    let user = get_user_from_cookie(&jar, &state.db)
        .await?
        .ok_or(StatusCode::UNAUTHORIZED)?;
    if user.is_admin != 1 {
        return Err(StatusCode::FORBIDDEN);
    }
    let users = state
        .db
        .list_users_admin()
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(Json(serde_json::to_value(users).unwrap()))
}

pub async fn revoke_user_sessions(
    State(state): State<Arc<AppState>>,
    jar: CookieJar,
    Path(user_id): Path<i64>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    let user = get_user_from_cookie(&jar, &state.db)
        .await?
        .ok_or(StatusCode::UNAUTHORIZED)?;
    if user.is_admin != 1 {
        return Err(StatusCode::FORBIDDEN);
    }
    let uname = state
        .db
        .get_user_by_id(user_id)
        .ok()
        .flatten()
        .map(|u| u.display_name)
        .unwrap_or_else(|| format!("#{user_id}"));
    let n = state
        .db
        .delete_user_sessions(user_id)
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    audit::record(
        &state.db,
        &user,
        actions::SESSION_REVOKE,
        "",
        &format!("user={uname} revoked={n}"),
    );
    Ok(Json(serde_json::json!({ "revoked": n })))
}

// ── ACL ──

pub async fn set_acl(
    State(state): State<Arc<AppState>>,
    jar: CookieJar,
    Json(body): Json<crate::models::SetAclRequest>,
) -> Result<StatusCode, StatusCode> {
    let user = get_user_from_cookie(&jar, &state.db)
        .await?
        .ok_or(StatusCode::UNAUTHORIZED)?;
    if user.is_admin != 1 {
        return Err(StatusCode::FORBIDDEN);
    }
    // ACL rules grant only `read` or `write`; full control is the `is_admin`
    // user flag, so an ACL-level "admin" value is rejected.
    if !matches!(body.permission.as_str(), "read" | "write") {
        return Err(StatusCode::BAD_REQUEST);
    }
    if body.user_id.is_none() && body.group_id.is_none() {
        return Err(StatusCode::BAD_REQUEST);
    }
    let normalized_path = crate::acl::sanitize_path(&body.path).ok_or(StatusCode::BAD_REQUEST)?;
    state
        .db
        .set_acl(&normalized_path, body.user_id, body.group_id, &body.permission)
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    audit::record(
        &state.db,
        &user,
        actions::ACL_SET,
        &normalized_path,
        &format!(
            "permission={} target={}",
            body.permission,
            acl_target_label(&state.db, body.user_id, body.group_id)
        ),
    );
    Ok(StatusCode::CREATED)
}

fn acl_target_label(db: &crate::db::Database, user_id: Option<i64>, group_id: Option<i64>) -> String {
    match (user_id, group_id) {
        (Some(uid), _) => format!(
            "user:{}",
            db.get_user_by_id(uid)
                .ok()
                .flatten()
                .map(|u| u.display_name)
                .unwrap_or_else(|| format!("#{uid}"))
        ),
        (_, Some(gid)) => format!(
            "group:{}",
            db.get_group_by_id(gid)
                .ok()
                .flatten()
                .map(|g| g.name)
                .unwrap_or_else(|| format!("#{gid}"))
        ),
        (None, None) => "?".to_string(),
    }
}

pub async fn update_acl(
    State(state): State<Arc<AppState>>,
    jar: CookieJar,
    Path(acl_id): Path<i64>,
    Json(body): Json<crate::models::SetAclRequest>,
) -> Result<StatusCode, StatusCode> {
    let user = get_user_from_cookie(&jar, &state.db)
        .await?
        .ok_or(StatusCode::UNAUTHORIZED)?;
    if user.is_admin != 1 {
        return Err(StatusCode::FORBIDDEN);
    }
    if !matches!(body.permission.as_str(), "read" | "write") {
        return Err(StatusCode::BAD_REQUEST);
    }
    if body.user_id.is_none() && body.group_id.is_none() {
        return Err(StatusCode::BAD_REQUEST);
    }
    let normalized_path = crate::acl::sanitize_path(&body.path).ok_or(StatusCode::BAD_REQUEST)?;
    let updated = state
        .db
        .update_acl(acl_id, &normalized_path, body.user_id, body.group_id, &body.permission)
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    if !updated {
        return Err(StatusCode::NOT_FOUND);
    }
    audit::record(
        &state.db,
        &user,
        actions::ACL_SET,
        &normalized_path,
        &format!(
            "updated id={acl_id} permission={} target={}",
            body.permission,
            acl_target_label(&state.db, body.user_id, body.group_id)
        ),
    );
    Ok(StatusCode::OK)
}

pub async fn check_acl(
    State(state): State<Arc<AppState>>,
    jar: CookieJar,
    Query(query): Query<AclCheckQuery>,
) -> Result<Json<AclCheckResponse>, StatusCode> {
    let user = get_user_from_cookie(&jar, &state.db)
        .await?
        .ok_or(StatusCode::UNAUTHORIZED)?;
    if user.is_admin != 1 {
        return Err(StatusCode::FORBIDDEN);
    }

    let normalized = crate::acl::sanitize_path(&query.path).ok_or(StatusCode::BAD_REQUEST)?;
    let acl_entries = state
        .db
        .list_acl_entries()
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let all_acl_full = state
        .db
        .list_all_acl()
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let groups = state
        .db
        .list_groups()
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let group_names: HashMap<i64, String> = groups.into_iter().map(|g| (g.id, g.name)).collect();

    let raw_user_id = query.user_id.as_deref().map(str::trim).unwrap_or("");
    let (subject, effective_group_ids, is_guest, via_default) =
        if raw_user_id.is_empty() || raw_user_id == "guest" {
            let guest_groups = state
                .db
                .get_guest_group_id()
                .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
                .into_iter()
                .collect::<Vec<_>>();
            (
                crate::db::UserRow {
                    id: crate::auth::session::GUEST_USER_ID,
                    oidc_sub: String::new(),
                    display_name: "guest".to_string(),
                    email: None,
                    is_admin: 0,
                },
                guest_groups,
                true,
                false,
            )
        } else {
            let uid: i64 = raw_user_id.parse().map_err(|_| StatusCode::BAD_REQUEST)?;
            let target = state
                .db
                .get_user_by_id(uid)
                .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
                .ok_or(StatusCode::NOT_FOUND)?;
            let explicit = state
                .db
                .get_user_groups(uid)
                .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
            let effective = state
                .db
                .get_effective_groups(uid)
                .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
            let via_default = explicit.is_empty() && !effective.is_empty() && target.is_admin != 1;
            (target, effective, false, via_default)
        };

    let effective_groups: Vec<String> = effective_group_ids
        .iter()
        .map(|gid| {
            group_names
                .get(gid)
                .cloned()
                .unwrap_or_else(|| format!("#{gid}"))
        })
        .collect();

    let is_admin = subject.is_admin == 1;
    let can_read = crate::acl::can_access(
        &subject,
        &effective_group_ids,
        &acl_entries,
        &normalized,
        &crate::acl::Permission::Read,
    );
    let can_write = crate::acl::can_access(
        &subject,
        &effective_group_ids,
        &acl_entries,
        &normalized,
        &crate::acl::Permission::Write,
    );
    let display_path = crate::acl::display_path_for(
        &subject,
        &effective_group_ids,
        &acl_entries,
        &normalized,
    );

    let mut matched: Vec<(usize, &crate::db::AclEntryRowFull)> = all_acl_full
        .iter()
        .filter_map(|e| {
            let ep = crate::acl::normalize_path(&e.path);
            let applies = ep.is_empty()
                || normalized == ep
                || normalized.starts_with(&format!("{ep}/"));
            if !applies {
                return None;
            }
            let matches_subject = e.user_id == Some(subject.id)
                || e.group_id
                    .map(|g| effective_group_ids.contains(&g))
                    .unwrap_or(false);
            matches_subject.then_some((ep.len(), e))
        })
        .collect();
    matched.sort_by(|(la, a), (lb, b)| lb.cmp(la).then(a.id.cmp(&b.id)));
    let max_len = matched.first().map(|(l, _)| *l);
    let matched_rules: Vec<AclMatchedRule> = matched
        .into_iter()
        .map(|(l, e)| {
            let target = match (e.user_id, e.group_id) {
                (Some(uid), _) => {
                    let name = e
                        .user_name
                        .clone()
                        .unwrap_or_else(|| format!("#{uid}"));
                    format!("user:{name}")
                }
                (_, Some(gid)) => {
                    let name = e
                        .group_name
                        .clone()
                        .or_else(|| group_names.get(&gid).cloned())
                        .unwrap_or_else(|| format!("#{gid}"));
                    format!("group:{name}")
                }
                (None, None) => "?".to_string(),
            };
            AclMatchedRule {
                id: e.id,
                path: e.path.clone(),
                target,
                permission: e.permission.clone(),
                winning: !is_admin && Some(l) == max_len,
            }
        })
        .collect();

    Ok(Json(AclCheckResponse {
        path: normalized,
        target_name: subject.display_name,
        is_guest,
        is_admin,
        effective_groups,
        via_default,
        can_read,
        can_write,
        display_path,
        matched_rules,
    }))
}

pub async fn remove_acl(
    State(state): State<Arc<AppState>>,
    jar: CookieJar,
    Path(acl_id): Path<i64>,
) -> Result<StatusCode, StatusCode> {
    let user = get_user_from_cookie(&jar, &state.db)
        .await?
        .ok_or(StatusCode::UNAUTHORIZED)?;
    if user.is_admin != 1 {
        return Err(StatusCode::FORBIDDEN);
    }
    // Capture what is being removed so the audit entry stays meaningful after
    // the row is gone.
    let removed = state
        .db
        .list_acl_entries()
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .into_iter()
        .find(|e| e.id == acl_id);
    state
        .db
        .remove_acl(acl_id)
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    if let Some(entry) = removed {
        audit::record(
            &state.db,
            &user,
            actions::ACL_REMOVE,
            &entry.path,
            &format!("permission={} id={}", entry.permission, entry.id),
        );
    }
    Ok(StatusCode::OK)
}

pub async fn list_acl(
    State(state): State<Arc<AppState>>,
    jar: CookieJar,
) -> Result<Json<serde_json::Value>, StatusCode> {
    let user = get_user_from_cookie(&jar, &state.db)
        .await?
        .ok_or(StatusCode::UNAUTHORIZED)?;
    if user.is_admin != 1 {
        return Err(StatusCode::FORBIDDEN);
    }
    let acls = state
        .db
        .list_all_acl()
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(Json(serde_json::to_value(acls).unwrap()))
}

// ── Audit log ──

/// Query parameters for [`list_audit`].
#[derive(serde::Deserialize)]
pub struct AuditQuery {
    /// Page size, 1..=500 (default 100).
    #[serde(default)]
    pub limit: Option<u32>,
    /// Row offset into the filtered result set.
    #[serde(default)]
    pub offset: Option<u32>,
    /// Exact action filter (e.g. `delete`, `login`, `acl.set`).
    #[serde(default)]
    pub action: Option<String>,
    /// Substring filter over username/path/detail.
    #[serde(default)]
    pub q: Option<String>,
}

/// Paged audit entries (newest first) plus the total count under the same
/// filter. Admin only.
pub async fn list_audit(
    State(state): State<Arc<AppState>>,
    jar: CookieJar,
    Query(query): Query<AuditQuery>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    let user = get_user_from_cookie(&jar, &state.db)
        .await?
        .ok_or(StatusCode::UNAUTHORIZED)?;
    if user.is_admin != 1 {
        return Err(StatusCode::FORBIDDEN);
    }
    let limit = query.limit.unwrap_or(100).clamp(1, 500);
    let offset = query.offset.unwrap_or(0);
    let (total, entries) = state
        .db
        .list_audit(limit, offset, query.action.as_deref(), query.q.as_deref())
        .map_err(|e| {
            tracing::error!("Failed to list audit log: {}", e);
            StatusCode::INTERNAL_SERVER_ERROR
        })?;
    Ok(Json(serde_json::json!({ "total": total, "entries": entries })))
}

/// Wipe the whole audit log. The wipe itself is audited (recorded after the
/// clear so the entry survives), so the log always shows who emptied it and
/// when. Admin only.
pub async fn clear_audit(
    State(state): State<Arc<AppState>>,
    jar: CookieJar,
) -> Result<StatusCode, StatusCode> {
    let user = get_user_from_cookie(&jar, &state.db)
        .await?
        .ok_or(StatusCode::UNAUTHORIZED)?;
    if user.is_admin != 1 {
        return Err(StatusCode::FORBIDDEN);
    }
    let n = state
        .db
        .clear_audit()
        .map_err(|e| {
            tracing::error!("Failed to clear audit log: {}", e);
            StatusCode::INTERNAL_SERVER_ERROR
        })?;
    audit::record(
        &state.db,
        &user,
        "audit.clear",
        "",
        &format!("cleared {n} entries"),
    );
    Ok(StatusCode::OK)
}

// ── Stats & Maintenance ──

pub async fn get_stats(
    State(state): State<Arc<AppState>>,
    jar: CookieJar,
) -> Result<Json<serde_json::Value>, StatusCode> {
    let user = get_user_from_cookie(&jar, &state.db)
        .await?
        .ok_or(StatusCode::UNAUTHORIZED)?;
    if user.is_admin != 1 {
        return Err(StatusCode::FORBIDDEN);
    }

    let counts = state
        .db
        .get_admin_counts()
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let (_, recent_audit) = state
        .db
        .list_audit(8, 0, None, None)
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;

    let (trash_enabled, trash_item_count, trash_total_bytes) = match state.config.trash_path() {
        None => (false, 0usize, 0u64),
        Some(trash) => {
            let (entries, total_bytes) = scan_trash(&trash);
            (true, entries.len(), total_bytes)
        }
    };

    let runtime = serde_json::json!({
        "base_url": state.config.base_url(),
        "audit_retention_days": state.config.server.audit_retention_days,
        "session_cookie_secure": state.config.server.session_cookie_secure,
        "trusted_hosts_configured": !state.config.server.trusted_hosts.is_empty(),
        "admin_user_configured": state.config.server.admin_user.is_some(),
        "libfw": {
            "compression": state.config.libfw.compression,
            "compress_level": state.config.libfw.compress_level_json(),
            "concurrency": state.config.libfw.concurrency,
            "chunk_size": state.config.libfw.chunk_size,
            "auto_tune": state.config.libfw.auto_tune,
            "max_upload_size": state.config.libfw.max_upload_size,
            "max_fallback_bytes": state.config.libfw.effective_max_fallback_bytes(),
        }
    });

    Ok(Json(serde_json::json!({
        "counts": counts,
        "trash": {
            "enabled": trash_enabled,
            "item_count": trash_item_count,
            "total_bytes": trash_total_bytes,
        },
        "runtime": runtime,
        "recent_audit": recent_audit,
    })))
}

pub async fn maintenance_cleanup(
    State(state): State<Arc<AppState>>,
    jar: CookieJar,
) -> Result<Json<serde_json::Value>, StatusCode> {
    let user = get_user_from_cookie(&jar, &state.db)
        .await?
        .ok_or(StatusCode::UNAUTHORIZED)?;
    if user.is_admin != 1 {
        return Err(StatusCode::FORBIDDEN);
    }

    let s = state
        .db
        .delete_expired_sessions()
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let sh = state
        .db
        .delete_expired_shares()
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let a = state
        .db
        .prune_audit(state.config.server.audit_retention_days)
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;

    audit::record(
        &state.db,
        &user,
        actions::MAINTENANCE_CLEANUP,
        "",
        &format!("expired_sessions={s} expired_shares={sh} pruned_audit={a}"),
    );

    Ok(Json(serde_json::json!({
        "expired_sessions": s,
        "expired_shares": sh,
        "pruned_audit": a,
    })))
}

// ── Trash ──

const TRASH_LIST_LIMIT: usize = 1000;

fn format_mtime(md: &std::fs::Metadata) -> String {
    md.modified()
        .ok()
        .and_then(|t| {
            chrono::DateTime::from_timestamp(
                t.duration_since(std::time::UNIX_EPOCH).ok()?.as_secs() as i64,
                0,
            )
        })
        .map(|d| d.format("%Y-%m-%d %H:%M").to_string())
        .unwrap_or_default()
}

/// Iteratively walk `trash` without following symlinks, collecting regular
/// files and empty leaf directories. Returns `(entries, total_bytes)`.
fn scan_trash(trash: &std::path::Path) -> (Vec<TrashEntry>, u64) {
    if !trash.exists() {
        return (Vec::new(), 0);
    }
    let mut entries = Vec::new();
    let mut total_bytes: u64 = 0;
    let mut stack = vec![String::new()];

    while let Some(rel_dir) = stack.pop() {
        let full_dir = if rel_dir.is_empty() {
            trash.to_path_buf()
        } else {
            trash.join(&rel_dir)
        };
        let Ok(read_dir) = std::fs::read_dir(&full_dir) else {
            continue;
        };
        let mut has_any_child = false;
        for item in read_dir.flatten() {
            has_any_child = true;
            let name = item.file_name().to_string_lossy().to_string();
            let rel = if rel_dir.is_empty() {
                name.clone()
            } else {
                format!("{rel_dir}/{name}")
            };
            let full = trash.join(&rel);
            let Ok(md) = std::fs::symlink_metadata(&full) else {
                continue;
            };
            if md.file_type().is_symlink() {
                continue;
            }
            if md.is_dir() {
                stack.push(rel);
            } else if md.is_file() {
                let size = md.len();
                total_bytes = total_bytes.saturating_add(size);
                entries.push(TrashEntry {
                    path: rel,
                    name,
                    is_dir: false,
                    size,
                    deleted_at: format_mtime(&md),
                });
            }
        }
        if !has_any_child && !rel_dir.is_empty() {
            if let Ok(md) = std::fs::symlink_metadata(&full_dir) {
                if !md.file_type().is_symlink() && md.is_dir() {
                    let name = rel_dir.rsplit('/').next().unwrap_or(&rel_dir).to_string();
                    entries.push(TrashEntry {
                        path: rel_dir,
                        name,
                        is_dir: true,
                        size: 0,
                        deleted_at: format_mtime(&md),
                    });
                }
            }
        }
    }

    entries.sort_by(|a, b| {
        b.deleted_at
            .cmp(&a.deleted_at)
            .then_with(|| a.path.cmp(&b.path))
    });
    (entries, total_bytes)
}

/// Remove empty parent directories strictly inside `trash`.
fn prune_empty_parents(trash: &std::path::Path, start: Option<&std::path::Path>) {
    let mut cur = start.map(std::path::Path::to_path_buf);
    while let Some(dir) = cur {
        if dir == trash || !dir.starts_with(trash) {
            break;
        }
        match std::fs::remove_dir(&dir) {
            Ok(()) => cur = dir.parent().map(std::path::Path::to_path_buf),
            Err(_) => break,
        }
    }
}

pub async fn list_trash(
    State(state): State<Arc<AppState>>,
    jar: CookieJar,
) -> Result<Json<TrashListResponse>, StatusCode> {
    let user = get_user_from_cookie(&jar, &state.db)
        .await?
        .ok_or(StatusCode::UNAUTHORIZED)?;
    if user.is_admin != 1 {
        return Err(StatusCode::FORBIDDEN);
    }
    let Some(trash) = state.config.trash_path() else {
        return Ok(Json(TrashListResponse {
            enabled: false,
            entries: Vec::new(),
            total_bytes: 0,
        }));
    };
    let (mut entries, total_bytes) = scan_trash(&trash);
    entries.truncate(TRASH_LIST_LIMIT);
    Ok(Json(TrashListResponse {
        enabled: true,
        entries,
        total_bytes,
    }))
}

pub async fn restore_trash(
    State(state): State<Arc<AppState>>,
    jar: CookieJar,
    Json(body): Json<TrashRestoreRequest>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    let user = get_user_from_cookie(&jar, &state.db)
        .await?
        .ok_or(StatusCode::UNAUTHORIZED)?;
    if user.is_admin != 1 {
        return Err(StatusCode::FORBIDDEN);
    }
    let trash = state.config.trash_path().ok_or(StatusCode::BAD_REQUEST)?;
    let root = state.config.root_dir().clone();
    let rel = crate::acl::sanitize_path(&body.path)
        .filter(|p| !p.is_empty())
        .ok_or(StatusCode::BAD_REQUEST)?;

    crate::api::files::ensure_no_symlink(&trash, &rel)?;
    crate::api::files::ensure_no_symlink(&root, &rel)?;

    let src = trash.join(&rel);
    let src_md = std::fs::symlink_metadata(&src).map_err(|_| StatusCode::NOT_FOUND)?;
    if src_md.file_type().is_symlink() {
        return Err(StatusCode::FORBIDDEN);
    }

    let dst = root.join(&rel);
    if std::fs::symlink_metadata(&dst).is_ok() {
        return Err(StatusCode::CONFLICT);
    }
    if let Some(parent) = dst.parent() {
        std::fs::create_dir_all(parent).map_err(|e| {
            tracing::error!("Failed to create parent dirs for restore: {}", e);
            StatusCode::INTERNAL_SERVER_ERROR
        })?;
    }

    if let Err(first_err) = std::fs::rename(&src, &dst) {
        tracing::warn!(
            "trash restore rename '{}' -> '{}' failed ({}); falling back to copy+remove",
            src.display(),
            dst.display(),
            first_err
        );
        let copied = if src_md.is_dir() {
            crate::api::files::copy_dir_recursive(&src, &dst)
                .and_then(|()| std::fs::remove_dir_all(&src))
        } else {
            std::fs::copy(&src, &dst).and_then(|_| std::fs::remove_file(&src))
        };
        if let Err(e) = copied {
            tracing::error!("trash restore copy+remove failed: {}", e);
            return Err(StatusCode::INTERNAL_SERVER_ERROR);
        }
    }

    prune_empty_parents(&trash, src.parent());
    audit::record(&state.db, &user, actions::TRASH_RESTORE, &rel, "");
    Ok(Json(serde_json::json!({ "restored_path": rel })))
}

pub async fn delete_trash(
    State(state): State<Arc<AppState>>,
    jar: CookieJar,
    Json(body): Json<TrashDeleteRequest>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    let user = get_user_from_cookie(&jar, &state.db)
        .await?
        .ok_or(StatusCode::UNAUTHORIZED)?;
    if user.is_admin != 1 {
        return Err(StatusCode::FORBIDDEN);
    }
    let trash = state.config.trash_path().ok_or(StatusCode::BAD_REQUEST)?;

    if body.all == Some(true) {
        let mut deleted: usize = 0;
        if trash.exists() {
            let read_dir = std::fs::read_dir(&trash).map_err(|e| {
                tracing::error!("Failed to read trash dir: {}", e);
                StatusCode::INTERNAL_SERVER_ERROR
            })?;
            for item in read_dir.flatten() {
                let p = item.path();
                let Ok(md) = std::fs::symlink_metadata(&p) else {
                    continue;
                };
                let res = if md.file_type().is_symlink() {
                    std::fs::remove_file(&p)
                } else if md.is_dir() {
                    std::fs::remove_dir_all(&p)
                } else {
                    std::fs::remove_file(&p)
                };
                if let Err(e) = res {
                    tracing::error!("Failed to remove trash item '{}': {}", p.display(), e);
                    return Err(StatusCode::INTERNAL_SERVER_ERROR);
                }
                deleted += 1;
            }
        }
        audit::record(
            &state.db,
            &user,
            actions::TRASH_EMPTY,
            "",
            &format!("deleted={deleted}"),
        );
        return Ok(Json(serde_json::json!({ "deleted": deleted })));
    }

    let raw = body.path.as_deref().ok_or(StatusCode::BAD_REQUEST)?;
    let rel = crate::acl::sanitize_path(raw)
        .filter(|p| !p.is_empty())
        .ok_or(StatusCode::BAD_REQUEST)?;
    crate::api::files::ensure_no_symlink(&trash, &rel)?;

    let target = trash.join(&rel);
    let md = std::fs::symlink_metadata(&target).map_err(|_| StatusCode::NOT_FOUND)?;
    if md.file_type().is_symlink() {
        return Err(StatusCode::FORBIDDEN);
    }
    let res = if md.is_dir() {
        std::fs::remove_dir_all(&target)
    } else {
        std::fs::remove_file(&target)
    };
    if let Err(e) = res {
        tracing::error!("Failed to delete trash item '{}': {}", target.display(), e);
        return Err(StatusCode::INTERNAL_SERVER_ERROR);
    }
    prune_empty_parents(&trash, target.parent());
    audit::record(&state.db, &user, actions::TRASH_DELETE, &rel, "");
    Ok(Json(serde_json::json!({ "deleted": 1 })))
}
