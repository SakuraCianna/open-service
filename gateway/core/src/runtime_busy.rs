use std::sync::{atomic::Ordering, Arc};

use axum::{extract::State, Json};
use serde::Serialize;

use crate::AppState;

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct RuntimeBusy {
    active_downloads: usize,
    applio_start_pending: bool,
}

pub async fn get(State(state): State<Arc<AppState>>) -> Json<RuntimeBusy> {
    Json(snapshot(&state))
}

fn snapshot(state: &AppState) -> RuntimeBusy {
    RuntimeBusy {
        active_downloads: state.extract_tasks.iter().filter(|task| {
            !matches!(task.status.as_str(), "completed" | "error" | "cancelled")
        }).count(),
        applio_start_pending: state.applio_pending_generation.load(Ordering::Acquire) != 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn idle_and_pending_start_have_no_user_details() {
        let state = crate::tests::test_state().await;
        assert_eq!(snapshot(&state), RuntimeBusy { active_downloads: 0, applio_start_pending: false });
        state.applio_pending_generation.store(7, Ordering::Release);
        let value = serde_json::to_value(snapshot(&state)).unwrap();
        assert_eq!(value, serde_json::json!({"active_downloads":0,"applio_start_pending":true}));
    }
}
