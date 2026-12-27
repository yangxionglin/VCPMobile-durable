//! Coalesced foreground sync. Model recovery always finishes before sync writes.
use super::sync_service::{read_desktop_config_revision, start_sync, SyncState};
use crate::vcp_modules::db_manager::DbState;
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, Runtime};
use tokio::sync::{Mutex, Notify};

#[derive(Default)]
pub(crate) struct AutoSync {
    admission: Arc<Mutex<()>>,
    requested: AtomicU64,
    wake: Notify,
    finished: Mutex<BTreeMap<u64, bool>>,
}

impl AutoSync {
    async fn wait_for_request(&self, observed: u64, delay: Duration) {
        let deadline = tokio::time::sleep(delay);
        tokio::pin!(deadline);
        while self.requested.load(Ordering::SeqCst) == observed {
            tokio::select! {
                _ = self.wake.notified() => {},
                _ = &mut deadline => break,
            }
        }
    }
}

// Serialize the short admission windows, never the whole model generation.
// The caller holds this through begin_stream_message's transaction commit.
pub(crate) async fn before_chat<R: Runtime>(
    app: &AppHandle<R>,
) -> Result<Option<tokio::sync::OwnedMutexGuard<()>>, String> {
    let Some(state) = app.try_state::<AutoSync>() else {
        return Ok(None);
    };
    let guard = state.admission.clone().lock_owned().await;
    super::sync_service::stop_sync_before_chat(app).await?;
    Ok(Some(guard))
}

pub(crate) async fn admit_sync<R: Runtime>(
    app: &AppHandle<R>,
) -> Option<tokio::sync::OwnedMutexGuard<()>> {
    let state = app.try_state::<AutoSync>()?;
    Some(state.admission.clone().lock_owned().await)
}

pub(crate) fn request<R: Runtime>(app: &AppHandle<R>) {
    if let Some(state) = app.try_state::<AutoSync>() {
        state.requested.fetch_add(1, Ordering::SeqCst);
        state.wake.notify_one();
    }
}

pub(crate) async fn session_finished(app: &AppHandle, id: u64, success: bool) {
    if let Some(state) = app.try_state::<AutoSync>() {
        let mut finished = state.finished.lock().await;
        finished.insert(id, success);
        while finished.len() > 64 {
            finished.pop_first();
        }
        drop(finished);
        state.wake.notify_one();
    }
}

const REVISION_INTERVAL: Duration = Duration::from_secs(4);
const MAX_BACKOFF: Duration = Duration::from_secs(60);

#[derive(Default)]
struct SyncedThrough {
    request: u64,
    revision: Option<String>,
}

impl SyncedThrough {
    fn needs_sync(&self, request: u64, revision: Option<&String>) -> bool {
        self.request != request || revision.is_some_and(|r| self.revision.as_ref() != Some(r))
    }

    fn record(&mut self, request: u64, revision: Option<String>) {
        self.request = request;
        if revision.is_some() {
            self.revision = revision;
        }
    }
}

pub(crate) fn install(app: &AppHandle) {
    if !cfg!(target_os = "ios") {
        return;
    }
    if app.try_state::<AutoSync>().is_none() {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let state = app.state::<AutoSync>();
        let mut synced = SyncedThrough::default();
        let mut poll_delay = REVISION_INTERVAL;
        let mut retry_delay = REVISION_INTERVAL;
        request(&app);
        loop {
            if !crate::vcp_modules::lifecycle_manager::is_app_in_foreground(&app) {
                state.wake.notified().await;
                continue;
            }
            // Snapshot both sides before opening a session. A send or reply committed
            // while that session runs stays dirty even if its completion arrives later.
            let epoch = state.requested.load(Ordering::SeqCst);
            let revision = read_desktop_config_revision(&app).await;
            // The revision check is the existing authenticated heartbeat.
            // Publish only its availability, never the endpoint or credentials.
            let _ = app.emit("vcp-desktop-reachable", revision.is_some());
            if !synced.needs_sync(epoch, revision.as_ref()) {
                let delay = if revision.is_some() {
                    REVISION_INTERVAL
                } else {
                    poll_delay
                };
                poll_delay = if revision.is_some() {
                    REVISION_INTERVAL
                } else {
                    (delay * 2).min(MAX_BACKOFF)
                };
                state.wait_for_request(epoch, delay).await;
                continue;
            }
            // Give a local send time to acquire generation admission before syncing.
            tokio::time::sleep(Duration::from_millis(350)).await;
            if !crate::vcp_modules::lifecycle_manager::is_app_in_foreground(&app) {
                continue;
            }
            let db = app.state::<DbState>();
            let busy =
                sqlx::query_scalar::<_, bool>("SELECT EXISTS(SELECT 1 FROM active_generations)")
                    .fetch_one(&db.pool)
                    .await
                    .unwrap_or(true);
            if busy {
                tokio::select! { _ = state.wake.notified() => {}, _ = tokio::time::sleep(Duration::from_secs(5)) => {} }
                continue;
            }
            #[cfg(not(target_os = "android"))]
            if let Err(error) = crate::vcp_modules::vcp_client::cleanup_mobile_jobs(&app).await {
                log::warn!("[AutoSync] Remote task cleanup deferred: {error}");
            }
            if !crate::vcp_modules::lifecycle_manager::is_app_in_foreground(&app) {
                continue;
            }
            let success = match start_sync(app.clone(), app.state::<SyncState>(), true).await {
                Ok(id) => loop {
                    if let Some(success) = state.finished.lock().await.remove(&id) {
                        break success;
                    }
                    if app.state::<SyncState>().session_has_ended(id).await {
                        // The owner may have panicked before publishing its receipt.
                        // Read once more in case it finished while acquiring the lock.
                        break state.finished.lock().await.remove(&id).unwrap_or(false);
                    }
                    tokio::select! { _ = state.wake.notified() => {}, _ = tokio::time::sleep(Duration::from_secs(2)) => {} }
                },
                Err(error) => {
                    log::debug!("[AutoSync] Deferred: {error}");
                    false
                }
            };
            if success {
                synced.record(epoch, revision);
                poll_delay = REVISION_INTERVAL;
                retry_delay = REVISION_INTERVAL;
                // The database can change even when the desktop revision is unchanged
                // or unavailable (e.g. a locally requested catch-up). Refresh the view.
                let _ = app.emit("vcp-auto-sync-applied", ());
            } else {
                // New user work can wake a failed/offline attempt immediately.
                state.wait_for_request(epoch, retry_delay).await;
                retry_delay = (retry_delay * 2).min(MAX_BACKOFF);
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::{AutoSync, SyncedThrough, MAX_BACKOFF};
    use std::sync::atomic::Ordering;

    #[tokio::test]
    async fn new_send_interrupts_offline_backoff_but_stale_wakes_do_not() {
        let state = AutoSync::default();
        let wait = state.wait_for_request(0, MAX_BACKOFF);
        tokio::pin!(wait);
        state.wake.notify_one();
        assert!(futures_util::poll!(wait.as_mut()).is_pending());
        state.requested.fetch_add(1, Ordering::SeqCst);
        state.wake.notify_one();
        assert!(futures_util::poll!(wait.as_mut()).is_ready());
    }

    #[test]
    fn successful_session_only_acknowledges_its_starting_snapshot() {
        let mut cursor = SyncedThrough::default();
        let user = String::from("desktop:1");
        let reply = String::from("desktop:2");
        assert!(cursor.needs_sync(1, Some(&user)));
        cursor.record(1, Some(user.clone()));
        assert!(!cursor.needs_sync(1, Some(&user)));
        assert!(cursor.needs_sync(2, Some(&user)));
        assert!(cursor.needs_sync(1, Some(&reply)));
        assert!(cursor.needs_sync(2, None));
        cursor.record(2, None);
        assert!(!cursor.needs_sync(2, None));
        assert!(!cursor.needs_sync(2, Some(&user)));
        assert!(cursor.needs_sync(2, Some(&reply)));
    }
}
