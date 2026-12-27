use crate::model_permissions::{
    CommunityEndpointRow, CommunityEndpointVisibility, CommunityModelParts, PermissionStore,
};
use crate::types::SafetyFeature;
use sqlx::sqlite::{SqlitePool, SqlitePoolOptions, SqliteRow};
use sqlx::{QueryBuilder, Row, Sqlite};

/// Disposable local schema only. These statements are never run automatically
/// by `connect`; callers must explicitly initialize a local/test database.
pub const COMMUNITY_SCHEMA_STATEMENTS: &[&str] = &[
    "PRAGMA foreign_keys = ON",
    r#"CREATE TABLE IF NOT EXISTS user (
        id TEXT PRIMARY KEY,
        github_username TEXT,
        banned INTEGER DEFAULT 0,
        ban_expires INTEGER
    )"#,
    r#"CREATE TABLE IF NOT EXISTS community_endpoint (
        id TEXT PRIMARY KEY,
        owner_user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        description TEXT,
        type TEXT NOT NULL DEFAULT 'proxy'
            CHECK (type IN ('proxy', 'prompt_agent', 'code_agent', 'endpoint_agent')),
        base_url TEXT NOT NULL DEFAULT '',
        upstream_model TEXT NOT NULL DEFAULT '',
        required_safety_features TEXT NOT NULL DEFAULT '[]',
        payload TEXT NOT NULL DEFAULT '{}',
        visibility TEXT NOT NULL DEFAULT 'private'
            CHECK (visibility IN ('private', 'unlisted', 'public')),
        pending_payload TEXT,
        pending_visibility TEXT
            CHECK (pending_visibility IS NULL OR pending_visibility IN ('private', 'public')),
        pending_at INTEGER,
        hidden_at INTEGER,
        hidden_reason TEXT,
        hidden_by TEXT,
        created_at INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL DEFAULT 0,
        CHECK (type NOT IN ('prompt_agent', 'code_agent') OR upstream_model = id),
        CHECK (
            (type = 'prompt_agent' AND base_url = 'https://agent-runtime.invalid/api/agent-runtime/v1')
            OR (type = 'code_agent' AND base_url = 'https://code-agent-runtime.invalid/v1/responses')
            OR type NOT IN ('prompt_agent', 'code_agent')
        )
    )"#,
    "CREATE INDEX IF NOT EXISTS idx_community_endpoint_owner_user_id ON community_endpoint(owner_user_id)",
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_community_endpoint_owner_name ON community_endpoint(owner_user_id, name)",
    "CREATE UNIQUE INDEX IF NOT EXISTS user_github_username_unique ON user(lower(github_username))",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommunityUser {
    pub id: String,
    pub github_username: Option<String>,
    pub banned: bool,
    pub ban_expires: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommunityListing {
    pub id: String,
    pub owner_user_id: String,
    pub name: String,
    pub title: String,
    pub description: Option<String>,
    pub endpoint_type: String,
    pub base_url: String,
    pub upstream_model: String,
    pub required_safety_features: Vec<SafetyFeature>,
    pub payload: String,
    pub visibility: CommunityEndpointVisibility,
    pub pending_payload: Option<String>,
    pub pending_visibility: Option<CommunityEndpointVisibility>,
    pub pending_at: Option<i64>,
    pub hidden_at: Option<i64>,
    pub hidden_reason: Option<String>,
    pub hidden_by: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Clone)]
pub struct SqlitePermissionStore {
    pool: SqlitePool,
}

/// A synchronous snapshot for the existing pure `PermissionStore` API. The
/// SQLx adapter itself is async; snapshots make that boundary explicit.
#[derive(Debug, Clone)]
pub struct SqlitePermissionSnapshot {
    rows: Vec<CommunityEndpointRow>,
}

impl SqlitePermissionSnapshot {
    pub fn rows(&self) -> &[CommunityEndpointRow] {
        &self.rows
    }
}

impl PermissionStore for SqlitePermissionSnapshot {
    fn community_endpoint_rows(
        &self,
        ids: &[CommunityModelParts],
    ) -> Result<Vec<CommunityEndpointRow>, String> {
        Ok(self
            .rows
            .iter()
            .filter(|row| {
                ids.iter().any(|id| {
                    row.owner_github_username == id.owner_github_username
                        && row.name == id.model_name
                })
            })
            .cloned()
            .collect())
    }
}

fn visibility_name(visibility: CommunityEndpointVisibility) -> &'static str {
    match visibility {
        CommunityEndpointVisibility::Private => "private",
        CommunityEndpointVisibility::Unlisted => "unlisted",
        CommunityEndpointVisibility::Public => "public",
    }
}

fn parse_visibility(value: &str) -> Result<CommunityEndpointVisibility, String> {
    match value {
        "private" => Ok(CommunityEndpointVisibility::Private),
        "unlisted" => Ok(CommunityEndpointVisibility::Unlisted),
        "public" => Ok(CommunityEndpointVisibility::Public),
        _ => Err(format!("invalid community visibility '{value}'")),
    }
}

fn parse_optional_visibility(
    value: Option<String>,
) -> Result<Option<CommunityEndpointVisibility>, String> {
    value.map(|value| parse_visibility(&value)).transpose()
}

fn listing_from_row(row: &SqliteRow) -> Result<CommunityListing, String> {
    let required_safety_features: String = row
        .try_get("required_safety_features")
        .map_err(|error| error.to_string())?;
    let pending_visibility: Option<String> = row
        .try_get("pending_visibility")
        .map_err(|error| error.to_string())?;
    Ok(CommunityListing {
        id: row.try_get("id").map_err(|error| error.to_string())?,
        owner_user_id: row
            .try_get("owner_user_id")
            .map_err(|error| error.to_string())?,
        name: row.try_get("name").map_err(|error| error.to_string())?,
        title: row.try_get("title").map_err(|error| error.to_string())?,
        description: row
            .try_get("description")
            .map_err(|error| error.to_string())?,
        endpoint_type: row.try_get("type").map_err(|error| error.to_string())?,
        base_url: row.try_get("base_url").map_err(|error| error.to_string())?,
        upstream_model: row
            .try_get("upstream_model")
            .map_err(|error| error.to_string())?,
        required_safety_features: serde_json::from_str(&required_safety_features)
            .map_err(|error| error.to_string())?,
        payload: row.try_get("payload").map_err(|error| error.to_string())?,
        visibility: parse_visibility(
            &row.try_get::<String, _>("visibility")
                .map_err(|error| error.to_string())?,
        )?,
        pending_payload: row
            .try_get("pending_payload")
            .map_err(|error| error.to_string())?,
        pending_visibility: parse_optional_visibility(pending_visibility)?,
        pending_at: row
            .try_get("pending_at")
            .map_err(|error| error.to_string())?,
        hidden_at: row
            .try_get("hidden_at")
            .map_err(|error| error.to_string())?,
        hidden_reason: row
            .try_get("hidden_reason")
            .map_err(|error| error.to_string())?,
        hidden_by: row
            .try_get("hidden_by")
            .map_err(|error| error.to_string())?,
        created_at: row
            .try_get("created_at")
            .map_err(|error| error.to_string())?,
        updated_at: row
            .try_get("updated_at")
            .map_err(|error| error.to_string())?,
    })
}

impl SqlitePermissionStore {
    /// Connect without running schema statements or migrations.
    pub async fn connect(database_url: &str) -> Result<Self, String> {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect(database_url)
            .await
            .map_err(|error| error.to_string())?;
        Ok(Self { pool })
    }

    /// Open a disposable in-memory database. Call `initialize_local_schema`
    /// explicitly when a local schema is needed.
    pub async fn connect_local() -> Result<Self, String> {
        Self::connect("sqlite::memory:").await
    }

    pub fn pool(&self) -> &SqlitePool {
        &self.pool
    }

    /// Initialize only a disposable local/test schema. This is deliberately a
    /// separate call and is never part of connection establishment.
    pub async fn initialize_local_schema(&self) -> Result<(), String> {
        for statement in COMMUNITY_SCHEMA_STATEMENTS {
            sqlx::query(statement)
                .execute(&self.pool)
                .await
                .map_err(|error| error.to_string())?;
        }
        Ok(())
    }

    pub async fn upsert_user(&self, user: &CommunityUser) -> Result<(), String> {
        sqlx::query(
            r#"INSERT INTO user (id, github_username, banned, ban_expires)
               VALUES (?, ?, ?, ?)
               ON CONFLICT(id) DO UPDATE SET
                   github_username = excluded.github_username,
                   banned = excluded.banned,
                   ban_expires = excluded.ban_expires"#,
        )
        .bind(user.id.clone())
        .bind(user.github_username.clone())
        .bind(user.banned as i64)
        .bind(user.ban_expires)
        .execute(&self.pool)
        .await
        .map_err(|error| error.to_string())?;
        Ok(())
    }

    pub async fn upsert_listing(&self, listing: &CommunityListing) -> Result<(), String> {
        let safety_features = serde_json::to_string(&listing.required_safety_features)
            .map_err(|error| error.to_string())?;
        sqlx::query(
            r#"INSERT INTO community_endpoint (
                   id, owner_user_id, name, title, description, type, base_url,
                   upstream_model, required_safety_features, payload, visibility,
                   pending_payload, pending_visibility, pending_at, hidden_at,
                   hidden_reason, hidden_by, created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(id) DO UPDATE SET
                   owner_user_id = excluded.owner_user_id,
                   name = excluded.name,
                   title = excluded.title,
                   description = excluded.description,
                   type = excluded.type,
                   base_url = excluded.base_url,
                   upstream_model = excluded.upstream_model,
                   required_safety_features = excluded.required_safety_features,
                   payload = excluded.payload,
                   visibility = excluded.visibility,
                   pending_payload = excluded.pending_payload,
                   pending_visibility = excluded.pending_visibility,
                   pending_at = excluded.pending_at,
                   hidden_at = excluded.hidden_at,
                   hidden_reason = excluded.hidden_reason,
                   hidden_by = excluded.hidden_by,
                   created_at = excluded.created_at,
                   updated_at = excluded.updated_at"#,
        )
        .bind(listing.id.clone())
        .bind(listing.owner_user_id.clone())
        .bind(listing.name.clone())
        .bind(listing.title.clone())
        .bind(listing.description.clone())
        .bind(listing.endpoint_type.clone())
        .bind(listing.base_url.clone())
        .bind(listing.upstream_model.clone())
        .bind(safety_features)
        .bind(listing.payload.clone())
        .bind(visibility_name(listing.visibility))
        .bind(listing.pending_payload.clone())
        .bind(listing.pending_visibility.map(visibility_name))
        .bind(listing.pending_at)
        .bind(listing.hidden_at)
        .bind(listing.hidden_reason.clone())
        .bind(listing.hidden_by.clone())
        .bind(listing.created_at)
        .bind(listing.updated_at)
        .execute(&self.pool)
        .await
        .map_err(|error| error.to_string())?;
        Ok(())
    }

    pub async fn get_listing(&self, id: &str) -> Result<Option<CommunityListing>, String> {
        let row = sqlx::query("SELECT * FROM community_endpoint WHERE id = ?")
            .bind(id)
            .fetch_optional(&self.pool)
            .await
            .map_err(|error| error.to_string())?;
        row.as_ref().map(listing_from_row).transpose()
    }

    /// Fetch permission rows using the same owner/name predicates as the
    /// TypeScript query. No production database is configured by this crate.
    pub async fn community_endpoint_rows(
        &self,
        ids: &[CommunityModelParts],
    ) -> Result<Vec<CommunityEndpointRow>, String> {
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let mut query = QueryBuilder::<Sqlite>::new(
            r#"SELECT
                   u.github_username AS owner_github_username,
                   ce.owner_user_id AS owner_user_id,
                   ce.name AS name,
                   ce.type AS endpoint_type,
                   ce.payload AS payload,
                   ce.visibility AS visibility,
                   ce.pending_visibility AS pending_visibility,
                   ce.pending_at AS pending_at,
                   u.banned AS banned,
                   u.ban_expires AS ban_expires
               FROM community_endpoint ce
               INNER JOIN user u ON ce.owner_user_id = u.id
               WHERE ce.name IN ( "#,
        );
        {
            let mut names = query.separated(", ");
            for id in ids {
                names.push_bind(id.model_name.clone());
            }
        }
        query.push(") AND lower(u.github_username) IN (");
        {
            let mut owners = query.separated(", ");
            for id in ids {
                owners.push_bind(id.owner_github_username.to_lowercase());
            }
        }
        query.push(")");
        let rows = query
            .build()
            .fetch_all(&self.pool)
            .await
            .map_err(|error| error.to_string())?;
        let mut output = Vec::new();
        for row in rows {
            let owner: Option<String> = row
                .try_get("owner_github_username")
                .map_err(|error| error.to_string())?;
            let Some(owner) = owner else {
                continue;
            };
            let visibility: String = row
                .try_get("visibility")
                .map_err(|error| error.to_string())?;
            let pending_visibility: Option<String> = row
                .try_get("pending_visibility")
                .map_err(|error| error.to_string())?;
            let banned: Option<i64> = row.try_get("banned").map_err(|error| error.to_string())?;
            output.push(CommunityEndpointRow {
                owner_github_username: owner,
                owner_user_id: row
                    .try_get("owner_user_id")
                    .map_err(|error| error.to_string())?,
                name: row.try_get("name").map_err(|error| error.to_string())?,
                endpoint_type: row
                    .try_get("endpoint_type")
                    .map_err(|error| error.to_string())?,
                payload: row.try_get("payload").map_err(|error| error.to_string())?,
                visibility: parse_visibility(&visibility)?,
                pending_visibility: parse_optional_visibility(pending_visibility)?,
                pending_at: row
                    .try_get("pending_at")
                    .map_err(|error| error.to_string())?,
                banned: banned.unwrap_or(0) != 0,
                ban_expires: row
                    .try_get("ban_expires")
                    .map_err(|error| error.to_string())?,
            });
        }
        Ok(output)
    }

    pub async fn snapshot(
        &self,
        ids: &[CommunityModelParts],
    ) -> Result<SqlitePermissionSnapshot, String> {
        Ok(SqlitePermissionSnapshot {
            rows: self.community_endpoint_rows(ids).await?,
        })
    }
}
