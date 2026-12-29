use super::sync_service::{request_desktop_sync_control, DESKTOP_ROUTE_MISSING};
use serde::{Deserialize, Serialize};
use tauri::AppHandle;

// Only pass progress fields through IPC. No general-purpose URL or response forwarding.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Progress {
    at: u64,
    #[serde(rename = "freeGB")]
    free_gb: Option<u64>,
    #[serde(rename = "memoryFreeMB")]
    memory_free_mb: Option<u64>,
    campaign: Option<Campaign>,
    crew: Option<Run>,
    tasks: Option<Vec<Ticket>>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Campaign {
    status: Option<String>,
    published: Option<u64>,
    reviewed: Option<u64>,
    held: Option<u64>,
    total: Option<u64>,
    published_at: Option<u64>,
    states: Option<Queue>,
}

#[derive(Deserialize, Serialize)]
struct Queue {
    ready: Option<u64>,
    sending: Option<u64>,
    review: Option<u64>,
    hold: Option<u64>,
}

#[derive(Deserialize, Serialize)]
struct Run {
    id: String,
    latest: Option<u64>,
    done: bool,
}

#[derive(Deserialize, Serialize)]
struct Ticket {
    #[serde(rename = "ref")]
    reference: String,
    owner: String,
    status: String,
    phase: Option<String>,
    updated: Option<u64>,
    steps: Option<u64>,
    finished: Option<u64>,
}

fn decode(value: serde_json::Value) -> Result<Progress, String> {
    let result: Progress = serde_json::from_value(value).map_err(|_| "INVALID_PROGRESS")?;
    if result.at == 0
        || result.at > 8_640_000_000_000_000
        || result.tasks.as_ref().is_some_and(|rows| {
            rows.len() > 250
                || rows.iter().any(|row| {
                    row.reference.len() != 8
                        || !row.reference.bytes().all(|b| b.is_ascii_hexdigit())
                        || row.owner.chars().count() > 40
                })
        })
    {
        return Err("INVALID_PROGRESS".into());
    }
    Ok(result)
}

#[tauri::command]
pub(crate) async fn read_companion_progress<R: tauri::Runtime>(
    handle: AppHandle<R>,
) -> Result<Progress, String> {
    if !crate::vcp_modules::lifecycle_manager::is_app_in_foreground(&handle) {
        return Err("BACKGROUND".into());
    }
    let result = request_desktop_sync_control(&handle, "/companion/progress", None)
        .await
        .map_err(|error| match error.as_str() {
            DESKTOP_ROUTE_MISSING => "UNAVAILABLE",
            "同步令牌校验未通过" => "UNAUTHORIZED",
            "COMPANION_PAUSED" => "PAUSED",
            message if message.starts_with("sync token") || message.contains(" URL ") => "CONFIG",
            _ => "OFFLINE",
        })?;
    decode(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn progress_uses_the_existing_sync_login_without_posting() {
        use crate::vcp_modules::{db_manager::DbState, settings_manager::SettingsState};
        use axum::{http::HeaderMap, routing::get, Json, Router};
        use tauri::Manager;
        let server = Router::new().route(
            "/api/mobile-sync/companion/progress",
            get(|headers: HeaderMap| async move {
                assert_eq!(headers["authorization"], "Bearer fixture-sync");
                Json(json!({"at": 1000, "tasks": [], "freeGB": 10, "memoryFreeMB": 42}))
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let task = tokio::spawn(async move { axum::serve(listener, server).await.unwrap() });
        let settings = json!({
            "syncServerUrl": format!("ws://{address}/ws-sync"),
            "syncHttpUrl": format!("http://{address}"),
            "syncToken": "fixture-sync",
        });
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::query("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at BIGINT NOT NULL)")
            .execute(&pool).await.unwrap();
        sqlx::raw_sql(include_str!("../../../migrations/0103_config_domains.sql"))
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO settings VALUES ('global', ?, 1)")
            .bind(settings.to_string())
            .execute(&pool)
            .await
            .unwrap();
        let app = tauri::test::mock_app();
        app.manage(DbState::new(pool, Default::default()));
        app.manage(SettingsState::new());
        let data = read_companion_progress(app.handle().clone()).await.unwrap();
        task.abort();
        assert_eq!(data.memory_free_mb, Some(42));
        assert_eq!(data.free_gb, Some(10));
        assert_eq!(data.at, 1000);
    }

    #[test]
    fn progress_excludes_private_fields_and_rejects_unexpected_records() {
        let data = json!({"at": 1000, "raw": "private", "tasks": [{
            "ref":"1111abcd", "owner":"example", "status":"running", "topic":"private"
        }]});
        let view = serde_json::to_string(&decode(data).unwrap()).unwrap();
        assert!(!view.contains("private"));
        assert!(decode(json!({"at":0})).is_err());
        assert!(decode(json!({"at":1000,"tasks":[{"ref":"topic"}]})).is_err());
        assert!(decode(json!({"message":"error"})).is_err());
    }
}
