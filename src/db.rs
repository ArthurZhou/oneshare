use rusqlite::{Connection, params};
use std::sync::{Arc, Mutex};

pub struct Database {
    pub conn: Mutex<Connection>,
    /// `[server] admin_user` from the config. When set, admin status is
    /// DERIVED from this value on every user load (matched against the
    /// display name or OIDC subject) and never read from the database, so
    /// granting/revoking admin is a config edit, not a DB write.
    pub admin_user: Option<String>,
    /// Process-wide snapshot of the ACL table. ACLs are read on EVERY file
    /// request; the table is tiny and changes rarely, so it is cached here
    /// and invalidated on every write (admin ACL edits, share create/revoke,
    /// cleanup). Clone-on-read shares one Arc with all concurrent requests.
    acl_cache: Mutex<Option<Arc<Vec<AclEntryRow>>>>,
}

/// Reserved `oidc_sub` namespace for temporary share identities. Deliberately
/// long and specific so a real OIDC subject cannot collide with it. A share
/// visitor is a fully VIRTUAL identity (no `users`/`groups_` rows — exactly
/// like the synthetic guest); the prefix marks its synthetic `oidc_sub` so
/// admin-flag derivation and re-share checks can recognize it.
pub const SHARE_SUB_PREFIX: &str = "oneshare-share:";

/// Synthetic user id for temporary share-link identities. Like
/// [`GUEST_USER_ID`](crate::auth::session::GUEST_USER_ID) (-1), it is negative
/// so it can never collide with a real `users.id` (positive autoincrement).
/// Share visitors' permissions come from
/// [`Database::get_share_acl_entries`], which synthesizes ACL entries owned
/// by this id — no row is ever written to `acl_entries`.
pub const SHARE_USER_ID: i64 = -2;

impl Database {
    pub fn new(path: &str, admin_user: Option<String>) -> Result<Self, rusqlite::Error> {
        let conn = Connection::open(path)?;
        let db = Database {
            conn: Mutex::new(conn),
            admin_user,
            acl_cache: Mutex::new(None),
        };
        db.migrate()?;
        Ok(db)
    }

    /// Compute the effective `is_admin` flag matching [`Self::apply_admin_flag`].
    fn compute_is_admin(&self, oidc_sub: &str, display_name: &str, stored: i64) -> i64 {
        if oidc_sub.starts_with(SHARE_SUB_PREFIX) {
            return 0;
        }
        if let Some(name) = &self.admin_user {
            return (name == display_name || name == oidc_sub) as i64;
        }
        stored
    }

    /// Apply the config-defined admin to a freshly loaded user row.
    ///
    /// Without `admin_user` the stored `is_admin` flag (legacy "first user
    /// becomes admin") is kept untouched. With it set, the flag is computed
    /// fresh on every load: the database value is ignored, so config changes
    /// take effect on the user's next request without re-login.
    fn apply_admin_flag(&self, mut user: UserRow) -> UserRow {
        // Temporary share-link identities (oidc_sub oneshare-share:<token>)
        // can NEVER be admins: their display_name is attacker-influenced (the
        // share title = shared file names), so a config `admin_user` match
        // would be a privilege-escalation vector.
        user.is_admin = self.compute_is_admin(&user.oidc_sub, &user.display_name, user.is_admin);
        user
    }

    fn migrate(&self) -> Result<(), rusqlite::Error> {
        let conn = self.conn.lock().unwrap();

        conn.execute_batch("PRAGMA journal_mode=WAL;")?;
        conn.execute_batch("PRAGMA foreign_keys=ON;")?;

        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                oidc_sub TEXT NOT NULL UNIQUE,
                display_name TEXT NOT NULL,
                email TEXT,
                is_admin INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL DEFAULT (datetime('now'))
            );

            CREATE TABLE IF NOT EXISTS sessions (
                id TEXT PRIMARY KEY,
                user_id INTEGER NOT NULL REFERENCES users(id),
                expires_at TEXT NOT NULL,
                created_at TEXT NOT NULL DEFAULT (datetime('now'))
            );

            CREATE TABLE IF NOT EXISTS groups_ (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL UNIQUE,
                description TEXT,
                created_at TEXT NOT NULL DEFAULT (datetime('now'))
            );

            CREATE TABLE IF NOT EXISTS user_groups (
                user_id INTEGER NOT NULL REFERENCES users(id),
                group_id INTEGER NOT NULL REFERENCES groups_(id),
                PRIMARY KEY (user_id, group_id)
            );

            CREATE TABLE IF NOT EXISTS acl_entries (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                path TEXT NOT NULL,
                user_id INTEGER REFERENCES users(id),
                group_id INTEGER REFERENCES groups_(id),
                permission TEXT NOT NULL CHECK(permission IN ('read','write')),
                created_at TEXT NOT NULL DEFAULT (datetime('now')),
                CHECK (user_id IS NOT NULL OR group_id IS NOT NULL)
            );

            CREATE INDEX IF NOT EXISTS idx_acl_path ON acl_entries(path);
            CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

            CREATE TABLE IF NOT EXISTS audit_log (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                ts TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
                user_id INTEGER,
                username TEXT NOT NULL,
                action TEXT NOT NULL,
                path TEXT NOT NULL DEFAULT '',
                detail TEXT NOT NULL DEFAULT ''
            );

            CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_log(ts);
            CREATE INDEX IF NOT EXISTS idx_audit_action ON audit_log(action);

            -- Temporary share links (the share feature). A link grants READ-ONLY
            -- access to exactly one file or folder tree, without login, until
            -- it expires (expires_at NULL = never). The stored path is the
            -- REAL path under the root; `display_path` keeps the path as the
            -- creating user saw it so the list UI never leaks real paths.
            CREATE TABLE IF NOT EXISTS share_links (
                token TEXT PRIMARY KEY,
                real_path TEXT NOT NULL,
                display_path TEXT NOT NULL DEFAULT '',
                name TEXT NOT NULL,
                is_dir INTEGER NOT NULL DEFAULT 0,
                created_by INTEGER NOT NULL,
                creator TEXT NOT NULL DEFAULT '',
                expires_at TEXT,
                created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
            );

            CREATE INDEX IF NOT EXISTS idx_share_links_expires ON share_links(expires_at);
            CREATE INDEX IF NOT EXISTS idx_share_links_creator ON share_links(created_by);

            -- Items of a MULTI-ITEM share (a virtual-root collection:
            -- share_links.real_path = '' and is_dir = 1, with one row here per
            -- top-level item). Single-file/folder shares store their path
            -- directly in share_links and have no rows here.
            CREATE TABLE IF NOT EXISTS share_items (
                token TEXT NOT NULL,
                real_path TEXT NOT NULL,
                display_path TEXT NOT NULL DEFAULT '',
                name TEXT NOT NULL,
                is_dir INTEGER NOT NULL DEFAULT 0,
                position INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (token, real_path)
            );

            CREATE INDEX IF NOT EXISTS idx_share_items_token ON share_items(token);
            ",
        )?;

        // Seed the reserved "default" group: it defines the permissions of
        // every user who has not been assigned to any explicit group. It is
        // idempotent so existing databases pick it up on the next startup.
        conn.execute(
            "INSERT OR IGNORE INTO groups_ (name, description)
             VALUES ('default', 'Fallback group: applies to users not in any explicit group')",
            [],
        )?;

        // Seed the reserved "guest" group: it defines the permissions of
        // unauthenticated (not logged in) visitors, so an admin can grant
        // public read access with a single ACL.
        conn.execute(
            "INSERT OR IGNORE INTO groups_ (name, description)
             VALUES ('guest', 'Fallback group: applies to unauthenticated (not logged in) visitors')",
            [],
        )?;

        // One-time migration (pre-share-group era): map the removed ACL-level
        // "admin" permission to `write`, the closest remaining capability.
        // Idempotent: re-running matches nothing. NOTE: older databases keep
        // their original CHECK constraint (SQLite cannot ALTER one), which
        // still accepts read/write — that is all we ever store.
        conn.execute(
            "UPDATE acl_entries SET permission='write' WHERE permission='admin'",
            [],
        )?;

        Ok(())
    }

    /// The reserved group name that holds permissions for unassigned users.
    pub const DEFAULT_GROUP_NAME: &'static str = "default";

    /// The reserved group name that holds permissions for unauthenticated
    /// (not logged in) visitors.
    pub const GUEST_GROUP_NAME: &'static str = "guest";

    /// ID of the reserved `default` group, if it exists.
    pub fn get_default_group_id(&self) -> Result<Option<i64>, rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        let id = conn.query_row(
            "SELECT id FROM groups_ WHERE name = ?1",
            params![Self::DEFAULT_GROUP_NAME],
            |r| r.get(0),
        );
        match id {
            Ok(id) => Ok(Some(id)),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(e) => Err(e),
        }
    }

    /// ID of the reserved `guest` group, if it exists.
    pub fn get_guest_group_id(&self) -> Result<Option<i64>, rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        let id = conn.query_row(
            "SELECT id FROM groups_ WHERE name = ?1",
            params![Self::GUEST_GROUP_NAME],
            |r| r.get(0),
        );
        match id {
            Ok(id) => Ok(Some(id)),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(e) => Err(e),
        }
    }

    /// The groups that actually apply to a user for ACL decisions.
    ///
    /// A user with explicit group memberships uses exactly those groups. A
    /// user with **no** memberships is treated as a member of the reserved
    /// `default` group, so admins can grant base permissions to every
    /// unassigned user with a single ACL.
    pub fn get_effective_groups(&self, user_id: i64) -> Result<Vec<i64>, rusqlite::Error> {
        let groups = self.get_user_groups(user_id)?;
        if !groups.is_empty() {
            return Ok(groups);
        }
        // No explicit groups → fall back to the `default` group.
        Ok(self
            .get_default_group_id()?
            .map(|id| vec![id])
            .unwrap_or_default())
    }

    pub fn get_user_by_oidc_sub(
        &self,
        oidc_sub: &str,
    ) -> Result<Option<UserRow>, rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, oidc_sub, display_name, email, is_admin FROM users WHERE oidc_sub = ?",
        )?;
        let mut rows = stmt.query(params![oidc_sub])?;
        if let Some(row) = rows.next()? {
            Ok(Some(self.apply_admin_flag(UserRow {
                id: row.get(0)?,
                oidc_sub: row.get(1)?,
                display_name: row.get(2)?,
                email: row.get(3)?,
                is_admin: row.get(4)?,
            })))
        } else {
            Ok(None)
        }
    }

    pub fn create_user(
        &self,
        oidc_sub: &str,
        display_name: &str,
        email: &str,
    ) -> Result<UserRow, rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        // Admin determination. With `[server] admin_user` configured, admin
        // status is derived from the config on EVERY load (see
        // `apply_admin_flag`) and is NOT authoritative in the database — the
        // stored flag merely mirrors the config for external inspection. Only
        // deployments without admin_user fall back to the legacy "first user
        // becomes admin" rule.
        let user_count: i64 =
            conn.query_row("SELECT COUNT(*) FROM users", [], |r| r.get(0))?;
        let is_admin = if self.admin_user.is_some() {
            (self.admin_user.as_deref() == Some(display_name)
                || self.admin_user.as_deref() == Some(oidc_sub)) as i64
        } else if user_count == 0 {
            1
        } else {
            0
        };

        // Two-step update-or-insert. We deliberately avoid
        // `INSERT ... ON CONFLICT DO UPDATE`: SQLite allocates a rowid on the
        // insert attempt even when the upsert resolves via the UPDATE branch,
        // so every re-login of an existing user would burn a fresh id and
        // inflate the `users.id` sequence (observed ids 1, 5, 34 ...).
        let existing: Option<i64> = match conn.query_row(
            "SELECT id FROM users WHERE oidc_sub = ?1",
            params![oidc_sub],
            |r| r.get(0),
        ) {
            Ok(id) => Some(id),
            Err(rusqlite::Error::QueryReturnedNoRows) => None,
            Err(e) => return Err(e),
        };

        if let Some(id) = existing {
            conn.execute(
                "UPDATE users SET display_name = ?1, email = ?2 WHERE id = ?3",
                params![display_name, email, id],
            )?;
        } else {
            conn.execute(
                "INSERT INTO users (oidc_sub, display_name, email, is_admin) VALUES (?1, ?2, ?3, ?4)",
                params![oidc_sub, display_name, email, is_admin],
            )?;
        }

        // ??? conn ???,?????? self.get_user_by_oidc_sub ?? Mutex ??
        let mut stmt = conn.prepare(
            "SELECT id, oidc_sub, display_name, email, is_admin FROM users WHERE oidc_sub = ?",
        )?;
        let mut rows = stmt.query(params![oidc_sub])?;
        if let Some(row) = rows.next()? {
            Ok(self.apply_admin_flag(UserRow {
                id: row.get(0)?,
                oidc_sub: row.get(1)?,
                display_name: row.get(2)?,
                email: row.get(3)?,
                is_admin: row.get(4)?,
            }))
        } else {
            Err(rusqlite::Error::QueryReturnedNoRows)
        }
    }
    pub fn create_session(&self, user_id: i64) -> Result<String, rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        let session_id = uuid::Uuid::new_v4().to_string();
        let expires = chrono::Utc::now() + chrono::Duration::hours(24);
        // Format in SQLite's `YYYY-MM-DD HH:MM:SS` UTC form so string
        // comparisons against `datetime('now')` match accurately.
        let expires_str = expires.format("%Y-%m-%d %H:%M:%S").to_string();
        conn.execute(
            "INSERT INTO sessions (id, user_id, expires_at) VALUES (?1, ?2, ?3)",
            params![session_id, user_id, expires_str],
        )?;
        Ok(session_id)
    }

    pub fn get_session_user(&self, session_id: &str) -> Result<Option<UserRow>, rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT u.id, u.oidc_sub, u.display_name, u.email, u.is_admin
             FROM sessions s JOIN users u ON s.user_id = u.id
             WHERE s.id = ? AND datetime(s.expires_at) > datetime('now')",
        )?;
        let mut rows = stmt.query(params![session_id])?;
        if let Some(row) = rows.next()? {
            Ok(Some(self.apply_admin_flag(UserRow {
                id: row.get(0)?,
                oidc_sub: row.get(1)?,
                display_name: row.get(2)?,
                email: row.get(3)?,
                is_admin: row.get(4)?,
            })))
        } else {
            Ok(None)
        }
    }

    pub fn delete_session(&self, session_id: &str) -> Result<(), rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        conn.execute("DELETE FROM sessions WHERE id = ?", params![session_id])?;
        Ok(())
    }

    pub fn delete_user_sessions(&self, user_id: i64) -> Result<usize, rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        conn.execute("DELETE FROM sessions WHERE user_id = ?1", params![user_id])
    }

    /// Remove sessions whose `expires_at` is in the past (called on a timer
    /// by the server; sessions are never read after expiry anyway, this just
    /// keeps the table from growing without bound). Returns the number of
    /// deleted rows.
    pub fn delete_expired_sessions(&self) -> Result<usize, rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        let n = conn.execute(
            "DELETE FROM sessions WHERE datetime(expires_at) <= datetime('now')",
            [],
        )?;
        Ok(n)
    }

    // ── Groups ──

    pub fn list_groups(&self) -> Result<Vec<GroupRow>, rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT g.id, g.name, g.description, COUNT(ug.user_id)
             FROM groups_ g
             LEFT JOIN user_groups ug ON ug.group_id = g.id
             GROUP BY g.id ORDER BY g.name",
        )?;
        let rows = stmt
            .query_map([], |row| {
                Ok(GroupRow {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    description: row.get(2)?,
                    member_count: row.get(3)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn create_group(&self, name: &str, description: &str) -> Result<GroupRow, rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO groups_ (name, description) VALUES (?1, ?2)",
            params![name, description],
        )?;
        let id = conn.last_insert_rowid();
        Ok(GroupRow {
            id,
            name: name.into(),
            description: Some(description.into()),
            member_count: 0,
        })
    }

    pub fn update_group(
        &self,
        group_id: i64,
        name: &str,
        description: &str,
    ) -> Result<Option<GroupRow>, rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        let affected = conn.execute(
            "UPDATE groups_ SET name = ?1, description = ?2 WHERE id = ?3",
            params![name, description, group_id],
        )?;
        if affected == 0 {
            return Ok(None);
        }
        let mut stmt = conn.prepare(
            "SELECT g.id, g.name, g.description, COUNT(ug.user_id)
             FROM groups_ g
             LEFT JOIN user_groups ug ON ug.group_id = g.id
             WHERE g.id = ?1
             GROUP BY g.id",
        )?;
        let mut rows = stmt.query(params![group_id])?;
        if let Some(row) = rows.next()? {
            Ok(Some(GroupRow {
                id: row.get(0)?,
                name: row.get(1)?,
                description: row.get(2)?,
                member_count: row.get(3)?,
            }))
        } else {
            Ok(None)
        }
    }

    pub fn delete_group(&self, group_id: i64) -> Result<(), rusqlite::Error> {
        {
            let conn = self.conn.lock().unwrap();
            conn.execute("DELETE FROM user_groups WHERE group_id = ?", params![group_id])?;
            conn.execute("DELETE FROM acl_entries WHERE group_id = ?", params![group_id])?;
            conn.execute("DELETE FROM groups_ WHERE id = ?", params![group_id])?;
        }
        self.invalidate_acl_cache();
        Ok(())
    }

    pub fn get_group_by_id(&self, group_id: i64) -> Result<Option<GroupRow>, rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT g.id, g.name, g.description, COUNT(ug.user_id)
             FROM groups_ g
             LEFT JOIN user_groups ug ON ug.group_id = g.id
             WHERE g.id = ?
             GROUP BY g.id",
        )?;
        let mut rows = stmt.query(params![group_id])?;
        if let Some(row) = rows.next()? {
            Ok(Some(GroupRow {
                id: row.get(0)?,
                name: row.get(1)?,
                description: row.get(2)?,
                member_count: row.get(3)?,
            }))
        } else {
            Ok(None)
        }
    }

    /// Look up a group by its (unique) name.
    pub fn get_group_by_name(&self, name: &str) -> Result<Option<GroupRow>, rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT g.id, g.name, g.description, COUNT(ug.user_id)
             FROM groups_ g
             LEFT JOIN user_groups ug ON ug.group_id = g.id
             WHERE g.name = ?
             GROUP BY g.id",
        )?;
        let mut rows = stmt.query(params![name])?;
        if let Some(row) = rows.next()? {
            Ok(Some(GroupRow {
                id: row.get(0)?,
                name: row.get(1)?,
                description: row.get(2)?,
                member_count: row.get(3)?,
            }))
        } else {
            Ok(None)
        }
    }

    pub fn add_user_to_group(&self, user_id: i64, group_id: i64) -> Result<(), rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT OR IGNORE INTO user_groups (user_id, group_id) VALUES (?1, ?2)",
            params![user_id, group_id],
        )?;
        Ok(())
    }

    pub fn remove_user_from_group(
        &self,
        user_id: i64,
        group_id: i64,
    ) -> Result<(), rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "DELETE FROM user_groups WHERE user_id = ? AND group_id = ?",
            params![user_id, group_id],
        )?;
        Ok(())
    }

    pub fn get_user_groups(&self, user_id: i64) -> Result<Vec<i64>, rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        let mut stmt =
            conn.prepare("SELECT group_id FROM user_groups WHERE user_id = ?")?;
        let ids = stmt
            .query_map(params![user_id], |row| row.get(0))?
            .collect::<Result<Vec<i64>, _>>()?;
        Ok(ids)
    }

    pub fn list_group_members(&self, group_id: i64) -> Result<Vec<UserRow>, rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT u.id, u.oidc_sub, u.display_name, u.email, u.is_admin
             FROM user_groups ug
             JOIN users u ON u.id = ug.user_id
             WHERE ug.group_id = ? ORDER BY u.display_name",
        )?;
        let rows = stmt
            .query_map(params![group_id], |row| {
                Ok(self.apply_admin_flag(UserRow {
                    id: row.get(0)?,
                    oidc_sub: row.get(1)?,
                    display_name: row.get(2)?,
                    email: row.get(3)?,
                    is_admin: row.get(4)?,
                }))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn list_users(&self) -> Result<Vec<UserRow>, rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, oidc_sub, display_name, email, is_admin FROM users ORDER BY id",
        )?;
        let rows = stmt
            .query_map([], |row| {
                Ok(self.apply_admin_flag(UserRow {
                    id: row.get(0)?,
                    oidc_sub: row.get(1)?,
                    display_name: row.get(2)?,
                    email: row.get(3)?,
                    is_admin: row.get(4)?,
                }))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn list_users_admin(&self) -> Result<Vec<AdminUserRow>, rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT u.id, u.oidc_sub, u.display_name, u.email, u.is_admin,
                    COUNT(CASE WHEN datetime(s.expires_at) > datetime('now') THEN 1 END) AS active_sessions,
                    u.created_at
             FROM users u
             LEFT JOIN sessions s ON s.user_id = u.id
             GROUP BY u.id
             ORDER BY u.id",
        )?;
        let rows = stmt
            .query_map([], |row| {
                let oidc_sub: String = row.get(1)?;
                let display_name: String = row.get(2)?;
                let stored_is_admin: i64 = row.get(4)?;
                Ok(AdminUserRow {
                    id: row.get(0)?,
                    is_admin: self.compute_is_admin(&oidc_sub, &display_name, stored_is_admin),
                    oidc_sub,
                    display_name,
                    email: row.get(3)?,
                    active_sessions: row.get(5)?,
                    created_at: row.get(6)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    // ── ACL ──

    pub fn set_acl(
        &self,
        path: &str,
        user_id: Option<i64>,
        group_id: Option<i64>,
        permission: &str,
    ) -> Result<(), rusqlite::Error> {
        {
            let conn = self.conn.lock().unwrap();
            let updated = conn.execute(
                "UPDATE acl_entries SET permission = ?4
                 WHERE path = ?1 AND user_id IS ?2 AND group_id IS ?3",
                params![path, user_id, group_id, permission],
            )?;
            if updated == 0 {
                conn.execute(
                    "INSERT INTO acl_entries (path, user_id, group_id, permission) VALUES (?1, ?2, ?3, ?4)",
                    params![path, user_id, group_id, permission],
                )?;
            }
        }
        self.invalidate_acl_cache();
        Ok(())
    }

    pub fn update_acl(
        &self,
        acl_id: i64,
        path: &str,
        user_id: Option<i64>,
        group_id: Option<i64>,
        permission: &str,
    ) -> Result<bool, rusqlite::Error> {
        let updated = {
            let conn = self.conn.lock().unwrap();
            conn.execute(
                "UPDATE acl_entries
                 SET path = ?1, user_id = ?2, group_id = ?3, permission = ?4
                 WHERE id = ?5",
                params![path, user_id, group_id, permission, acl_id],
            )?
        };
        self.invalidate_acl_cache();
        Ok(updated > 0)
    }

    pub fn remove_acl(&self, acl_id: i64) -> Result<(), rusqlite::Error> {
        {
            let conn = self.conn.lock().unwrap();
            conn.execute("DELETE FROM acl_entries WHERE id = ?", params![acl_id])?;
        }
        self.invalidate_acl_cache();
        Ok(())
    }

    /// All ACL entries. Exact/ancestor matching and path normalization are done
    /// in memory by the permission engine so LIKE wildcards in real file names
    /// can't leak permissions and stored paths may use either leading-slash form.
    pub fn list_acl_entries(&self) -> Result<Vec<AclEntryRow>, rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, path, user_id, group_id, permission FROM acl_entries ORDER BY length(path) DESC, id",
        )?;
        let rows = stmt
            .query_map([], |row| {
                Ok(AclEntryRow {
                    id: row.get(0)?,
                    path: row.get(1)?,
                    user_id: row.get(2)?,
                    group_id: row.get(3)?,
                    permission: row.get(4)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// Cached variant of [`Database::list_acl_entries`] — the ACL table is
    /// read on EVERY file request but changes rarely, so keep one shared
    /// snapshot and drop it on any write ([`Database::invalidate_acl_cache`]).
    pub fn list_acl_entries_cached(&self) -> Result<Arc<Vec<AclEntryRow>>, rusqlite::Error> {
        if let Some(cached) = self.acl_cache.lock().unwrap().clone() {
            return Ok(cached);
        }
        let entries = Arc::new(self.list_acl_entries()?);
        *self.acl_cache.lock().unwrap() = Some(entries.clone());
        Ok(entries)
    }

    /// Drop the ACL snapshot after any ACL-table write.
    pub fn invalidate_acl_cache(&self) {
        *self.acl_cache.lock().unwrap() = None;
    }

    pub fn list_all_acl(&self) -> Result<Vec<AclEntryRowFull>, rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT a.id, a.path, a.user_id, a.group_id, a.permission,
                    u.display_name as user_name, g.name as group_name
             FROM acl_entries a
             LEFT JOIN users u ON a.user_id = u.id
             LEFT JOIN groups_ g ON a.group_id = g.id
             ORDER BY a.path, a.id",
        )?;
        let rows = stmt
            .query_map([], |row| {
                Ok(AclEntryRowFull {
                    id: row.get(0)?,
                    path: row.get(1)?,
                    user_id: row.get(2)?,
                    group_id: row.get(3)?,
                    permission: row.get(4)?,
                    user_name: row.get(5)?,
                    group_name: row.get(6)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn get_user_by_id(&self, user_id: i64) -> Result<Option<UserRow>, rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, oidc_sub, display_name, email, is_admin FROM users WHERE id = ?",
        )?;
        let mut rows = stmt.query(params![user_id])?;
        if let Some(row) = rows.next()? {
            Ok(Some(self.apply_admin_flag(UserRow {
                id: row.get(0)?,
                oidc_sub: row.get(1)?,
                display_name: row.get(2)?,
                email: row.get(3)?,
                is_admin: row.get(4)?,
            })))
        } else {
            Ok(None)
        }
    }

    // ── Audit log ──

    /// Append an audit event. `ts` is filled in by SQLite (local wall-clock
    /// time, so the admin log reads naturally). Callers route through
    /// [`crate::audit::record`], which swallows errors — auditing must never
    /// fail the request that produced the event.
    pub fn insert_audit(
        &self,
        user_id: Option<i64>,
        username: &str,
        action: &str,
        path: &str,
        detail: &str,
    ) -> Result<(), rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO audit_log (user_id, username, action, path, detail)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![user_id, username, action, path, detail],
        )?;
        Ok(())
    }

    /// A page of audit entries (newest first) plus the total count under the
    /// same filter. `action`, when given, is an exact match; `q` is a
    /// substring match (`LIKE %q%`) over username/path/detail.
    pub fn list_audit(
        &self,
        limit: u32,
        offset: u32,
        action: Option<&str>,
        q: Option<&str>,
    ) -> Result<(i64, Vec<AuditRow>), rusqlite::Error> {
        let conn = self.conn.lock().unwrap();

        // Build the WHERE clause dynamically; values go through bound params.
        let mut where_clauses: Vec<String> = Vec::new();
        let mut bind: Vec<String> = Vec::new();
        if let Some(a) = action.filter(|a| !a.is_empty()) {
            where_clauses.push("action = ?".to_string());
            bind.push(a.to_string());
        }
        if let Some(q) = q.map(str::trim).filter(|q| !q.is_empty()) {
            where_clauses.push("(username LIKE ? OR path LIKE ? OR detail LIKE ?)".to_string());
            let like = format!("%{}%", q);
            bind.push(like.clone());
            bind.push(like.clone());
            bind.push(like);
        }
        let where_sql = if where_clauses.is_empty() {
            String::new()
        } else {
            format!("WHERE {}", where_clauses.join(" AND "))
        };

        let total: i64 = {
            let sql = format!("SELECT COUNT(*) FROM audit_log {}", where_sql);
            // rusqlite infers parameter types from usage; LIKE needs TEXT.
            let typed: Vec<&dyn rusqlite::ToSql> =
                bind.iter().map(|b| b as &dyn rusqlite::ToSql).collect();
            conn.query_row(&sql, typed.as_slice(), |r| r.get(0))?
        };

        let sql = format!(
            "SELECT id, ts, user_id, username, action, path, detail
             FROM audit_log {} ORDER BY id DESC LIMIT {} OFFSET {}",
            where_sql, limit.max(1), offset.max(0)
        );
        let typed: Vec<&dyn rusqlite::ToSql> =
            bind.iter().map(|b| b as &dyn rusqlite::ToSql).collect();
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt
            .query_map(typed.as_slice(), |row| {
                Ok(AuditRow {
                    id: row.get(0)?,
                    ts: row.get(1)?,
                    user_id: row.get(2)?,
                    username: row.get(3)?,
                    action: row.get(4)?,
                    path: row.get(5)?,
                    detail: row.get(6)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok((total, rows))
    }

    /// Delete every audit entry. Returns the number of removed rows.
    pub fn clear_audit(&self) -> Result<usize, rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        conn.execute("DELETE FROM audit_log", [])
    }

    /// Delete audit entries older than `days` days. `days == 0` means "keep
    /// forever" and removes nothing. Called at startup and by the hourly
    /// cleanup task so the table cannot grow without bound.
    pub fn prune_audit(&self, days: u32) -> Result<usize, rusqlite::Error> {
        if days == 0 {
            return Ok(0);
        }
        let conn = self.conn.lock().unwrap();
        // `days` is a validated u32, so interpolating it into the modifier is safe.
        let n = conn.execute(
            &format!(
                "DELETE FROM audit_log WHERE ts < datetime('now', 'localtime', '-{days} days')"
            ),
            [],
        )?;
        Ok(n)
    }

    // ── Share links（分享）──

    /// Create a share link. `expires_at` is `None` for a never-expiring link,
    /// otherwise a `YYYY-MM-DD HH:MM:SS` local-time string comparable with
    /// `datetime('now','localtime')`.
    pub fn create_share_link(
        &self,
        token: &str,
        real_path: &str,
        display_path: &str,
        name: &str,
        is_dir: bool,
        created_by: i64,
        creator: &str,
        expires_at: Option<&str>,
    ) -> Result<(), rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO share_links
             (token, real_path, display_path, name, is_dir, created_by, creator, expires_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                token,
                real_path,
                display_path,
                name,
                is_dir as i64,
                created_by,
                creator,
                expires_at
            ],
        )?;
        Ok(())
    }

    /// Look up an ACTIVE (non-expired) share link by token. Expired links are
    /// filtered out here so every caller (page, raw serve) fails closed.
    pub fn get_share_link(&self, token: &str) -> Result<Option<ShareLinkRow>, rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT token, real_path, display_path, name, is_dir, created_by, creator, expires_at
             FROM share_links
             WHERE token = ?1 AND (expires_at IS NULL OR expires_at > datetime('now', 'localtime'))",
            params![token],
            |row| {
                Ok(ShareLinkRow {
                    token: row.get(0)?,
                    real_path: row.get(1)?,
                    display_path: row.get(2)?,
                    name: row.get(3)?,
                    is_dir: row.get::<_, i64>(4)? != 0,
                    created_by: row.get(5)?,
                    creator: row.get(6)?,
                    expires_at: row.get(7)?,
                })
            },
        )
        .map(Some)
        .or_else(|e| match e {
            rusqlite::Error::QueryReturnedNoRows => Ok(None),
            other => Err(other),
        })
    }

    /// List share links. `only_user: Some(id)` restricts to links created by
    /// that user (regular users); `None` lists all (admin view). EXPIRED
    /// links are filtered out — they are invisible to receivers and only
    /// waiting for the hourly cleanup, so managing them is noise.
    pub fn list_share_links(
        &self,
        only_user: Option<i64>,
    ) -> Result<Vec<ShareLinkRow>, rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT token, real_path, display_path, name, is_dir, created_by, creator, expires_at
             FROM share_links
             WHERE (?1 IS NULL OR created_by = ?1)
               AND (expires_at IS NULL OR expires_at > datetime('now', 'localtime'))
             ORDER BY created_at DESC",
        )?;
        let rows = stmt
            .query_map(params![only_user], |row| {
                Ok(ShareLinkRow {
                    token: row.get(0)?,
                    real_path: row.get(1)?,
                    display_path: row.get(2)?,
                    name: row.get(3)?,
                    is_dir: row.get::<_, i64>(4)? != 0,
                    created_by: row.get(5)?,
                    creator: row.get(6)?,
                    expires_at: row.get(7)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// Revoke a share link. Returns false when the token does not exist.
    /// Any multi-item rows (share_items) are removed with it.
    pub fn delete_share_link(&self, token: &str) -> Result<bool, rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        let n = conn.execute("DELETE FROM share_links WHERE token = ?1", params![token])?;
        conn.execute("DELETE FROM share_items WHERE token = ?1", params![token])?;
        Ok(n > 0)
    }

    /// Add one top-level item to a multi-item (collection) share.
    /// `position` keeps the creator's original ordering for the landing page.
    pub fn add_share_item(
        &self,
        token: &str,
        real_path: &str,
        display_path: &str,
        name: &str,
        is_dir: bool,
        position: usize,
    ) -> Result<(), rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT OR IGNORE INTO share_items
             (token, real_path, display_path, name, is_dir, position)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![token, real_path, display_path, name, is_dir as i64, position as i64],
        )?;
        Ok(())
    }

    /// The top-level items of a collection share, in the order they were
    /// shared. Empty for single-file/folder shares.
    pub fn list_share_items(&self, token: &str) -> Result<Vec<ShareItemRow>, rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT real_path, display_path, name, is_dir
             FROM share_items WHERE token = ?1 ORDER BY position, name",
        )?;
        let rows = stmt
            .query_map(params![token], |row| {
                Ok(ShareItemRow {
                    real_path: row.get(0)?,
                    display_path: row.get(1)?,
                    name: row.get(2)?,
                    is_dir: row.get::<_, i64>(3)? != 0,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// Remove expired share links (expired links are already invisible via
    /// [`Database::get_share_link`]; this keeps the table small). Also removes
    /// the collection items of expired links. There is nothing else to clean:
    /// share visitors are virtual identities with no user/group/session/ACL
    /// rows. Returns the number of removed link rows.
    pub fn delete_expired_shares(&self) -> Result<usize, rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        // Expired collection items first (the revoke path handles them via
        // delete_share_link; the expiry path must too).
        conn.execute(
            "DELETE FROM share_items
             WHERE token IN (
                 SELECT token FROM share_links
                  WHERE expires_at IS NOT NULL AND expires_at <= datetime('now', 'localtime'))",
            [],
        )?;
        let n = conn.execute(
            "DELETE FROM share_links
             WHERE expires_at IS NOT NULL AND expires_at <= datetime('now', 'localtime')",
            [],
        )?;
        drop(conn);
        Ok(n)
    }

    /// The effective READ grants of a share link, synthesized as ACL entries.
    ///
    /// A share visitor is a VIRTUAL identity: no `users`/`groups_` rows, no
    /// `acl_entries` rows, no `sessions` rows. Its permissions come entirely
    /// from the share itself — the paths already stored in `share_links` and
    /// `share_items` — materialized here as read-only ACL entries owned by the
    /// synthetic [`SHARE_USER_ID`]. The synthetic ids are negative so they can
    /// never collide with a real `acl_entries.id`. Returns an empty vec for an
    /// unknown/expired token (fail closed), which makes the identity resolve
    /// to a user who can access nothing.
    pub fn get_share_acl_entries(&self, token: &str) -> Result<Vec<AclEntryRow>, rusqlite::Error> {
        let Some(link) = self.get_share_link(token)? else {
            return Ok(Vec::new());
        };
        let mut entries = Vec::new();
        let mut id = -1i64;
        let push = |path: String, entries: &mut Vec<AclEntryRow>, id: &mut i64| {
            entries.push(AclEntryRow {
                id: *id,
                path,
                user_id: Some(SHARE_USER_ID),
                group_id: None,
                permission: "read".to_string(),
            });
            *id -= 1;
        };
        if !link.real_path.is_empty() {
            push(link.real_path, &mut entries, &mut id);
        }
        for item in self.list_share_items(token)? {
            push(item.real_path, &mut entries, &mut id);
        }
        Ok(entries)
    }

    pub fn get_admin_counts(&self) -> Result<AdminCounts, rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        let users: i64 = conn.query_row("SELECT COUNT(*) FROM users", [], |r| r.get(0))?;
        let active_sessions: i64 = conn.query_row(
            "SELECT COUNT(*) FROM sessions WHERE datetime(expires_at) > datetime('now')",
            [],
            |r| r.get(0),
        )?;
        let groups: i64 = conn.query_row("SELECT COUNT(*) FROM groups_", [], |r| r.get(0))?;
        let acl_rules: i64 = conn.query_row("SELECT COUNT(*) FROM acl_entries", [], |r| r.get(0))?;
        let active_shares: i64 = conn.query_row(
            "SELECT COUNT(*) FROM share_links
             WHERE expires_at IS NULL OR expires_at > datetime('now', 'localtime')",
            [],
            |r| r.get(0),
        )?;
        let audit_entries: i64 =
            conn.query_row("SELECT COUNT(*) FROM audit_log", [], |r| r.get(0))?;
        Ok(AdminCounts {
            users,
            active_sessions,
            groups,
            acl_rules,
            active_shares,
            audit_entries,
        })
    }
}

/// One share link (see the `share_links` table). `real_path` is the true
/// filesystem path under the root; `display_path` is the path as the creating
/// user saw it (virtual for non-admins) and is what the owner's list UI shows.
#[derive(Debug, Clone, serde::Serialize)]
pub struct ShareLinkRow {
    pub token: String,
    pub real_path: String,
    pub display_path: String,
    pub name: String,
    pub is_dir: bool,
    pub created_by: i64,
    pub creator: String,
    /// `YYYY-MM-DD HH:MM:SS` local time; `None` = never expires.
    pub expires_at: Option<String>,
}

/// One top-level item of a multi-item (collection) share.
#[derive(Debug, Clone, serde::Serialize)]
pub struct ShareItemRow {
    pub real_path: String,
    pub display_path: String,
    pub name: String,
    pub is_dir: bool,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct UserRow {
    pub id: i64,
    pub oidc_sub: String,
    pub display_name: String,
    pub email: Option<String>,
    pub is_admin: i64,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct AdminUserRow {
    pub id: i64,
    pub oidc_sub: String,
    pub display_name: String,
    pub email: Option<String>,
    pub is_admin: i64,
    pub active_sessions: i64,
    pub created_at: String,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct AdminCounts {
    pub users: i64,
    pub active_sessions: i64,
    pub groups: i64,
    pub acl_rules: i64,
    pub active_shares: i64,
    pub audit_entries: i64,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct GroupRow {
    pub id: i64,
    pub name: String,
    pub description: Option<String>,
    pub member_count: i64,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct AclEntryRow {
    pub id: i64,
    pub path: String,
    pub user_id: Option<i64>,
    pub group_id: Option<i64>,
    pub permission: String,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct AclEntryRowFull {
    pub id: i64,
    pub path: String,
    pub user_id: Option<i64>,
    pub group_id: Option<i64>,
    pub permission: String,
    pub user_name: Option<String>,
    pub group_name: Option<String>,
}

/// One audit-log entry (see the `audit_log` table).
#[derive(Debug, Clone, serde::Serialize)]
pub struct AuditRow {
    pub id: i64,
    /// Local wall-clock time at insert (`datetime('now','localtime')`).
    pub ts: String,
    /// Acting user's id; `None`/`-1` for anonymous (guest) actors.
    pub user_id: Option<i64>,
    /// Display-name snapshot — survives user deletion.
    pub username: String,
    /// Event kind, e.g. `login`, `delete`, `acl.set` (see src/audit.rs).
    pub action: String,
    /// Display path the event applies to (may be empty for non-file events).
    pub path: String,
    /// Free-form extra info (e.g. move destination, trash note).
    pub detail: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_db(name: &str) -> Database {
        let dir = std::env::temp_dir().join(format!("oneshare-audit-{}-{}", name, std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        Database::new(dir.join("test.db").to_str().unwrap(), None).unwrap()
    }

    #[test]
    fn audit_insert_list_and_filter() {
        let db = temp_db("basic");
        db.insert_audit(Some(1), "alice", "login", "", "").unwrap();
        db.insert_audit(None, "guest", "token.read", "docs/a.txt", "op=read")
            .unwrap();
        db.insert_audit(Some(2), "bob", "delete", "docs/a.txt", "permanently deleted")
            .unwrap();

        let (total, rows) = db.list_audit(10, 0, None, None).unwrap();
        assert_eq!(total, 3);
        // Newest first.
        assert_eq!(rows[0].action, "delete");
        assert_eq!(rows[2].username, "alice");

        // Exact-action filter.
        let (total, rows) = db.list_audit(10, 0, Some("token.read"), None).unwrap();
        assert_eq!(total, 1);
        assert_eq!(rows[0].path, "docs/a.txt");

        // Substring filter over username/path/detail.
        let (total, _) = db.list_audit(10, 0, None, Some("alice")).unwrap();
        assert_eq!(total, 1);
        let (total, _) = db.list_audit(10, 0, None, Some("a.txt")).unwrap();
        assert_eq!(total, 2);

        // Pagination.
        let (total, rows) = db.list_audit(1, 1, None, None).unwrap();
        assert_eq!(total, 3);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].action, "token.read");
    }

    #[test]
    fn audit_clear_and_prune() {
        let db = temp_db("prune");
        db.insert_audit(Some(1), "alice", "login", "", "").unwrap();
        db.insert_audit(Some(2), "bob", "delete", "x.txt", "").unwrap();
        // Age one row artificially so retention has something to remove.
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "UPDATE audit_log SET ts = datetime('now', 'localtime', '-30 days') WHERE id = 1",
                [],
            )
            .unwrap();
        }
        // days == 0 keeps everything.
        assert_eq!(db.prune_audit(0).unwrap(), 0);
        assert_eq!(db.prune_audit(365).unwrap(), 0);

        let removed = db.prune_audit(7).unwrap();
        assert_eq!(removed, 1);
        // Only bob's recent entry survives.
        let (total, rows) = db.list_audit(10, 0, None, None).unwrap();
        assert_eq!(total, 1);
        assert_eq!(rows[0].username, "bob");

        assert_eq!(db.clear_audit().unwrap(), 1);
        let (total, _) = db.list_audit(10, 0, None, None).unwrap();
        assert_eq!(total, 0);
    }

    #[test]
    fn audit_table_exists_on_migrated_db() {
        // Database::new runs migrate(); a pre-existing DB without the table
        // must also pick it up on next startup (CREATE TABLE IF NOT EXISTS).
        let db = temp_db("migrate");
        let (total, _) = db.list_audit(10, 0, None, None).unwrap();
        assert_eq!(total, 0);
    }

    #[test]
    fn session_expiry_rejects_and_purges_expired_sessions() {
        let db = temp_db("session-expiry");
        let u = db.create_user("sub-1", "alice", "a@example.com").unwrap();
        let active_sid = db.create_session(u.id).unwrap();
        assert!(db.get_session_user(&active_sid).unwrap().is_some());

        // Insert an expired session in SQLite format and one in legacy RFC3339
        // format (same UTC day, 10 minutes ago) to verify both are rejected.
        let expired_dt = chrono::Utc::now() - chrono::Duration::minutes(10);
        let expired_sql = expired_dt.format("%Y-%m-%d %H:%M:%S").to_string();
        let expired_rfc = expired_dt.to_rfc3339();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO sessions (id, user_id, expires_at) VALUES (?1, ?2, ?3)",
                params!["expired-sql", u.id, expired_sql],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO sessions (id, user_id, expires_at) VALUES (?1, ?2, ?3)",
                params!["expired-rfc", u.id, expired_rfc],
            )
            .unwrap();
        }

        assert!(db.get_session_user("expired-sql").unwrap().is_none());
        assert!(db.get_session_user("expired-rfc").unwrap().is_none());
        assert_eq!(db.delete_expired_sessions().unwrap(), 2);
        // Active session survives cleanup.
        assert!(db.get_session_user(&active_sid).unwrap().is_some());
    }

    #[test]
    fn delete_group_invalidates_acl_cache() {
        let db = temp_db("delete-group-cache");
        let g = db.create_group("devs", "developers").unwrap();
        db.set_acl("docs", None, Some(g.id), "write").unwrap();
        assert_eq!(db.list_acl_entries_cached().unwrap().len(), 1);

        db.delete_group(g.id).unwrap();
        assert!(db.list_acl_entries_cached().unwrap().is_empty());
    }

    #[test]
    fn set_acl_deduplicates_same_path_and_target() {
        let db = temp_db("set-acl-upsert");
        let g = db.create_group("team", "team group").unwrap();
        let u = db.create_user("sub-u1", "alice", "a@example.com").unwrap();

        db.set_acl("docs", None, Some(g.id), "read").unwrap();
        db.set_acl("docs", None, Some(g.id), "write").unwrap();
        let entries = db.list_acl_entries_cached().unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].permission, "write");

        // Different target type on same path creates a separate row.
        db.set_acl("docs", Some(u.id), None, "read").unwrap();
        db.set_acl("docs", Some(u.id), None, "write").unwrap();
        let entries = db.list_acl_entries_cached().unwrap();
        assert_eq!(entries.len(), 2);
        assert!(entries.iter().any(|e| e.user_id == Some(u.id) && e.permission == "write"));
    }

    #[test]
    fn update_acl_modifies_row_and_invalidates_cache() {
        let db = temp_db("update-acl");
        let g = db.create_group("editors", "").unwrap();
        let u = db.create_user("sub-u2", "bob", "b@example.com").unwrap();

        db.set_acl("docs", None, Some(g.id), "read").unwrap();
        let id = db.list_acl_entries_cached().unwrap()[0].id;

        assert!(db.update_acl(id, "shared/docs", Some(u.id), None, "write").unwrap());
        let entries = db.list_acl_entries_cached().unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].path, "shared/docs");
        assert_eq!(entries[0].user_id, Some(u.id));
        assert_eq!(entries[0].group_id, None);
        assert_eq!(entries[0].permission, "write");

        assert!(!db.update_acl(99999, "x", None, Some(g.id), "read").unwrap());
    }

    #[test]
    fn update_group_renames_checks_missing_and_conflict() {
        let db = temp_db("update-group");
        let g1 = db.create_group("alpha", "first").unwrap();
        let g2 = db.create_group("beta", "second").unwrap();
        let u = db.create_user("sub-u3", "carol", "c@example.com").unwrap();
        db.add_user_to_group(u.id, g1.id).unwrap();

        let updated = db
            .update_group(g1.id, "alpha-renamed", "updated desc")
            .unwrap()
            .unwrap();
        assert_eq!(updated.id, g1.id);
        assert_eq!(updated.name, "alpha-renamed");
        assert_eq!(updated.description.as_deref(), Some("updated desc"));
        assert_eq!(updated.member_count, 1);

        assert!(db.update_group(99999, "missing", "").unwrap().is_none());
        let err = db.update_group(g2.id, "alpha-renamed", "").unwrap_err();
        assert!(matches!(err, rusqlite::Error::SqliteFailure(_, _)));
    }

    #[test]
    fn list_users_admin_and_delete_user_sessions() {
        let db = temp_db("users-admin-sessions");
        let u1 = db.create_user("sub-a", "alice", "a@example.com").unwrap();
        let u2 = db.create_user("sub-b", "bob", "b@example.com").unwrap();
        let _s1 = db.create_session(u1.id).unwrap();
        let _s2 = db.create_session(u1.id).unwrap();
        let _s3 = db.create_session(u2.id).unwrap();
        // Add an expired session for u1; must not be counted as active.
        let expired = (chrono::Utc::now() - chrono::Duration::minutes(5))
            .format("%Y-%m-%d %H:%M:%S")
            .to_string();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO sessions (id, user_id, expires_at) VALUES (?1, ?2, ?3)",
                params!["exp-1", u1.id, expired],
            )
            .unwrap();
        }

        let rows = db.list_users_admin().unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].display_name, "alice");
        assert_eq!(rows[0].is_admin, 1);
        assert_eq!(rows[0].active_sessions, 2);
        assert!(!rows[0].created_at.is_empty());
        assert_eq!(rows[1].display_name, "bob");
        assert_eq!(rows[1].is_admin, 0);
        assert_eq!(rows[1].active_sessions, 1);

        let removed = db.delete_user_sessions(u1.id).unwrap();
        assert_eq!(removed, 3); // includes expired row for that user
        let rows = db.list_users_admin().unwrap();
        assert_eq!(rows[0].active_sessions, 0);
        assert_eq!(rows[1].active_sessions, 1);
    }

    #[test]
    fn get_admin_counts_reports_active_entities() {
        let db = temp_db("admin-counts");
        let u = db.create_user("sub-c", "admin", "adm@example.com").unwrap();
        let _s = db.create_session(u.id).unwrap();
        let g = db.create_group("eng", "engineering").unwrap();
        db.set_acl("docs", None, Some(g.id), "read").unwrap();
        db.create_share_link("tok-active", "docs", "docs", "docs", true, u.id, "admin", None)
            .unwrap();
        db.create_share_link(
            "tok-expired",
            "docs",
            "docs",
            "docs",
            true,
            u.id,
            "admin",
            Some("2000-01-01 00:00:00"),
        )
        .unwrap();
        db.insert_audit(Some(u.id), "admin", "login", "", "").unwrap();

        let counts = db.get_admin_counts().unwrap();
        assert_eq!(counts.users, 1);
        assert_eq!(counts.active_sessions, 1);
        // default + guest + eng
        assert_eq!(counts.groups, 3);
        assert_eq!(counts.acl_rules, 1);
        assert_eq!(counts.active_shares, 1);
        assert_eq!(counts.audit_entries, 1);
    }
}
