use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    response::Response,
    Json,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;

use crate::{
    err_resp, extract_token_from_headers, hash_password, hash_token, i18n, now_unix,
    verify_password, AppState, SessionUser, INITIAL_FRIEND_PASSWORD,
};

pub fn user_view(user: &SessionUser, must_change_password: bool) -> Value {
    json!({
        "id": user.id,
        "email": user.email,
        "storage_dir": user.storage_dir,
        "role": user.role,
        "quota_gb": user.quota_gb,
        "must_change_password": must_change_password,
    })
}

pub async fn must_change_password(state: &AppState, user: &SessionUser) -> Result<bool, Response> {
    if user.role != "user" { return Ok(false); }
    let hash: String = sqlx::query_scalar("SELECT password_hash FROM users WHERE id = ?")
        .bind(user.id).fetch_optional(&state.db).await
        .map_err(|error| err_resp(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?
        .ok_or_else(|| err_resp(StatusCode::UNAUTHORIZED, "登录会话无效或已退出"))?;
    Ok(verify_password(INITIAL_FRIEND_PASSWORD, &hash))
}

pub async fn persist_login_session(
    state: &AppState, user: &SessionUser, verified_hash: &str, token_hash: &str, created_at: i64, expires_at: i64,
) -> Result<(), Response> {
    // A password change can commit after login verified the old hash. Do not
    // create a new session for that stale password after its peers were revoked.
    let inserted = sqlx::query("INSERT INTO sessions(token_hash,user_id,email,role,created_at,expires_at,last_seen_at) SELECT ?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM users WHERE id = ? AND password_hash = ? AND is_active = 1)")
        .bind(token_hash).bind(user.id).bind(&user.email).bind(&user.role).bind(created_at).bind(expires_at).bind(created_at)
        .bind(user.id).bind(verified_hash).execute(&state.db).await
        .map_err(|error| err_resp(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?;
    if inserted.rows_affected() != 1 {
        return Err(err_resp(StatusCode::UNAUTHORIZED, "邮箱账号或密码错误"));
    }
    Ok(())
}

#[derive(Deserialize)]
pub struct ChangeInitialPasswordRequest {
    new_password: String,
}

fn already_changed() -> Response {
    i18n::error_code(StatusCode::CONFLICT, "auth.initial_password_changed", json!({}))
}

async fn commit_initial_password(
    state: &AppState, user_id: i64, current_token_hash: &str, expected_hash: &str, new_hash: &str,
) -> Result<(), Response> {
    let mut tx = state.db.begin().await
        .map_err(|error| err_resp(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?;
    // Hashing happens before the transaction. Match the exact old hash and a
    // still-valid current session so a concurrent change/logout cannot be overwritten.
    let changed = sqlx::query(
        "UPDATE users SET password_hash = ? WHERE id = ? AND password_hash = ? AND role = 'user' AND is_active = 1 AND EXISTS (SELECT 1 FROM sessions WHERE token_hash = ? AND user_id = users.id AND expires_at >= ?)",
    ).bind(new_hash).bind(user_id).bind(expected_hash).bind(current_token_hash).bind(now_unix())
        .execute(&mut *tx).await
        .map_err(|error| err_resp(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?;
    if changed.rows_affected() != 1 { return Err(already_changed()); }
    sqlx::query("DELETE FROM sessions WHERE user_id = ? AND token_hash != ?")
        .bind(user_id).bind(current_token_hash).execute(&mut *tx).await
        .map_err(|error| err_resp(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?;
    tx.commit().await
        .map_err(|error| err_resp(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?;
    Ok(())
}

pub async fn change(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<ChangeInitialPasswordRequest>,
) -> Result<Json<Value>, Response> {
    let user = state.authenticate(&headers).await?;
    if user.role != "user" {
        return Err(i18n::error_code(StatusCode::CONFLICT, "auth.initial_password_friend_only", json!({})));
    }
    let old_hash: String = sqlx::query_scalar("SELECT password_hash FROM users WHERE id = ? AND role = 'user' AND is_active = 1")
        .bind(user.id).fetch_optional(&state.db).await
        .map_err(|error| err_resp(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?
        .ok_or_else(already_changed)?;
    if !verify_password(INITIAL_FRIEND_PASSWORD, &old_hash) { return Err(already_changed()); }
    let password = req.new_password.trim();
    if password.len() < 6 { return Err(err_resp(StatusCode::BAD_REQUEST, "新密码长度不能少于 6 个字符")); }
    if password == INITIAL_FRIEND_PASSWORD {
        return Err(i18n::error_code(StatusCode::BAD_REQUEST, "auth.initial_password_reused", json!({})));
    }
    let new_hash = hash_password(password)
        .map_err(|error| err_resp(StatusCode::INTERNAL_SERVER_ERROR, error))?;
    let token = extract_token_from_headers(&headers)
        .ok_or_else(|| err_resp(StatusCode::UNAUTHORIZED, "请先登录账号"))?;
    commit_initial_password(&state, user.id, &hash_token(&token), &old_hash, &new_hash).await?;
    Ok(Json(json!({"user":user_view(&user, false)})))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{body::Body, extract::Request, http::{header, HeaderValue}, routing::{get, post}, Router};
    use tower::ServiceExt;

    struct Fixture { state: Arc<AppState> }

    impl Fixture {
        async fn new() -> Self { Self { state: crate::tests::test_state().await } }

        async fn friend(&self, email: &str, password: &str) -> i64 {
            sqlx::query("INSERT INTO users(email,storage_dir,password_hash,role,quota_gb,is_active,created_at) VALUES(?,?,?,'user',1,1,?)")
                .bind(email).bind(crate::sanitize_email_to_dir(email)).bind(hash_password(password).unwrap()).bind(now_unix())
                .execute(&self.state.db).await.unwrap().last_insert_rowid()
        }

        async fn request(&self, method: &str, path: &str, headers: HeaderMap, body: Value) -> Response {
            let app = Router::new().route("/api/auth/login", post(crate::auth_login))
                .route("/api/auth/me", get(crate::auth_me))
                .route("/api/auth/initial-password", post(change))
                .layer(axum::middleware::from_fn(i18n::public_middleware))
                .with_state(self.state.clone());
            let mut request = Request::builder().method(method).uri(path)
                .body(Body::from(serde_json::to_vec(&body).unwrap())).unwrap();
            *request.headers_mut() = headers;
            request.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
            app.oneshot(request).await.unwrap()
        }

        async fn login(&self, email: &str, password: &str) -> (HeaderMap, Value) {
            let response = self.request("POST", "/api/auth/login", HeaderMap::new(), json!({"email":email,"password":password})).await;
            let cookie = response.headers().get(header::SET_COOKIE).unwrap().to_str().unwrap()
                .split(';').next().unwrap().to_string();
            let mut headers = HeaderMap::new();
            headers.insert(header::COOKIE, HeaderValue::from_str(&cookie).unwrap());
            (headers, body(response, StatusCode::OK).await)
        }

        async fn me(&self, headers: HeaderMap) -> Value {
            body(self.request("GET", "/api/auth/me", headers, Value::Null).await, StatusCode::OK).await
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let root = &self.state.storage_root;
            let project = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().parent().unwrap();
            if root.starts_with(project.join("target/test-data")) && root.file_name()
                .is_some_and(|name| name.to_string_lossy().starts_with("open-service-test-")) {
                let _ = std::fs::remove_dir_all(root);
            }
        }
    }

    async fn body(response: Response, status: StatusCode) -> Value {
        assert_eq!(response.status(), status);
        let bytes = axum::body::to_bytes(response.into_body(), 65536).await.unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    #[tokio::test]
    async fn initial_password_login_and_refresh_flags_only_initial_friends() {
        let fixture = Fixture::new().await;
        fixture.friend("new@example.invalid", INITIAL_FRIEND_PASSWORD).await;
        fixture.friend("existing@example.invalid", "already-changed-password").await;
        let (new_headers, login) = fixture.login("new@example.invalid", INITIAL_FRIEND_PASSWORD).await;
        assert_eq!(login["user"]["must_change_password"], true);
        assert_eq!(fixture.me(new_headers).await["must_change_password"], true);
        let (old_headers, login) = fixture.login("existing@example.invalid", "already-changed-password").await;
        assert_eq!(login["user"]["must_change_password"], false);
        assert_eq!(fixture.me(old_headers).await["must_change_password"], false);
        sqlx::query("UPDATE users SET password_hash = ? WHERE role = 'admin'")
            .bind(hash_password(INITIAL_FRIEND_PASSWORD).unwrap()).execute(&fixture.state.db).await.unwrap();
        let admin_email: String = sqlx::query_scalar("SELECT email FROM users WHERE role = 'admin'")
            .fetch_one(&fixture.state.db).await.unwrap();
        let (admin_headers, login) = fixture.login(&admin_email, INITIAL_FRIEND_PASSWORD).await;
        assert_eq!(login["user"]["must_change_password"], false);
        assert_eq!(fixture.me(admin_headers).await["must_change_password"], false);
        body(fixture.request("POST", "/api/auth/login", HeaderMap::new(), json!({
            "email":"new@example.invalid","password":"incorrect-password"
        })).await, StatusCode::UNAUTHORIZED).await;
    }

    #[tokio::test]
    async fn initial_password_change_keeps_current_cookie_revokes_others_and_isolates_accounts() {
        let fixture = Fixture::new().await;
        let alice = fixture.friend("alice@example.invalid", INITIAL_FRIEND_PASSWORD).await;
        let bob = fixture.friend("bob@example.invalid", INITIAL_FRIEND_PASSWORD).await;
        let (current, _) = fixture.login("alice@example.invalid", INITIAL_FRIEND_PASSWORD).await;
        let (other, _) = fixture.login("alice@example.invalid", INITIAL_FRIEND_PASSWORD).await;
        let (bob_headers, _) = fixture.login("bob@example.invalid", INITIAL_FRIEND_PASSWORD).await;
        let response = fixture.request("POST", "/api/auth/initial-password", current.clone(), json!({
            "new_password":"  friend-new-password  ","user_id":bob,"email":"bob@example.invalid"
        })).await;
        assert!(!response.headers().contains_key(header::SET_COOKIE));
        let changed = body(response, StatusCode::OK).await;
        assert_eq!(changed["user"]["id"], alice);
        assert_eq!(changed["user"]["must_change_password"], false);
        assert!(changed["user"].get("password_hash").is_none());
        assert!(fixture.state.authenticate(&current).await.is_ok());
        assert_eq!(fixture.state.authenticate(&other).await.unwrap_err().status(), StatusCode::UNAUTHORIZED);
        assert_eq!(fixture.me(current.clone()).await["must_change_password"], false);
        assert_eq!(fixture.me(bob_headers).await["must_change_password"], true);
        let sessions: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM sessions WHERE user_id = ?")
            .bind(alice).fetch_one(&fixture.state.db).await.unwrap();
        assert_eq!(sessions, 1);
        let hash: String = sqlx::query_scalar("SELECT password_hash FROM users WHERE id = ?")
            .bind(alice).fetch_one(&fixture.state.db).await.unwrap();
        assert!(verify_password("friend-new-password", &hash));
        assert!(!verify_password(INITIAL_FRIEND_PASSWORD, &hash));
        let (_, login) = fixture.login("alice@example.invalid", "friend-new-password").await;
        assert_eq!(login["user"]["must_change_password"], false);
        body(fixture.request("POST", "/api/auth/login", HeaderMap::new(), json!({
            "email":"alice@example.invalid","password":INITIAL_FRIEND_PASSWORD
        })).await, StatusCode::UNAUTHORIZED).await;
        let conflict = body(fixture.request("POST", "/api/auth/initial-password", current, json!({
            "new_password":"second-new-password"
        })).await, StatusCode::CONFLICT).await;
        assert_eq!(conflict["code"], "auth.initial_password_changed");
        assert!(verify_password("friend-new-password", &hash));
    }

    #[tokio::test]
    async fn initial_password_rejects_default_weak_anonymous_admin_and_existing_accounts() {
        let fixture = Fixture::new().await;
        fixture.friend("new@example.invalid", INITIAL_FRIEND_PASSWORD).await;
        fixture.friend("existing@example.invalid", "existing-password").await;
        let (headers, _) = fixture.login("new@example.invalid", INITIAL_FRIEND_PASSWORD).await;
        for (password, code) in [("", "auth.password_short"), ("12345", "auth.password_short"),
            ("123456", "auth.initial_password_reused"), (" 123456 ", "auth.initial_password_reused")] {
            let response = body(fixture.request("POST", "/api/auth/initial-password", headers.clone(), json!({"new_password":password})).await, StatusCode::BAD_REQUEST).await;
            assert_eq!(response["code"], code);
        }
        assert_eq!(fixture.me(headers).await["must_change_password"], true);
        body(fixture.request("POST", "/api/auth/initial-password", HeaderMap::new(), json!({"new_password":"valid-password"})).await, StatusCode::UNAUTHORIZED).await;
        let admin_headers = crate::tests::authenticated_headers(&fixture.state).await;
        let response = body(fixture.request("POST", "/api/auth/initial-password", admin_headers, json!({"new_password":"valid-password"})).await, StatusCode::CONFLICT).await;
        assert_eq!(response["code"], "auth.initial_password_friend_only");
        let (old_headers, _) = fixture.login("existing@example.invalid", "existing-password").await;
        let mut english = old_headers.clone();
        english.insert(header::ACCEPT_LANGUAGE, HeaderValue::from_static("en"));
        let response = body(fixture.request("POST", "/api/auth/initial-password", english, json!({"new_password":"valid-password"})).await, StatusCode::CONFLICT).await;
        assert_eq!(response["code"], "auth.initial_password_changed");
        assert!(response["error"].as_str().unwrap().starts_with("The initial password has already been changed"));
        assert!(fixture.state.authenticate(&old_headers).await.is_ok());
        let old_hash: String = sqlx::query_scalar("SELECT password_hash FROM users WHERE email = 'existing@example.invalid'")
            .fetch_one(&fixture.state.db).await.unwrap();
        assert!(verify_password("existing-password", &old_hash));
    }

    #[tokio::test]
    async fn initial_password_cas_rejects_stale_hash_or_another_accounts_token() {
        let fixture = Fixture::new().await;
        let alice = fixture.friend("alice@example.invalid", INITIAL_FRIEND_PASSWORD).await;
        fixture.friend("bob@example.invalid", INITIAL_FRIEND_PASSWORD).await;
        let (alice_headers, _) = fixture.login("alice@example.invalid", INITIAL_FRIEND_PASSWORD).await;
        let (bob_headers, _) = fixture.login("bob@example.invalid", INITIAL_FRIEND_PASSWORD).await;
        let expected: String = sqlx::query_scalar("SELECT password_hash FROM users WHERE id = ?")
            .bind(alice).fetch_one(&fixture.state.db).await.unwrap();
        let attempted = hash_password("attempted-new-password").unwrap();
        let bob_token = hash_token(&extract_token_from_headers(&bob_headers).unwrap());
        assert_eq!(commit_initial_password(&fixture.state, alice, &bob_token, &expected, &attempted).await.unwrap_err().status(), StatusCode::CONFLICT);
        let actual = hash_password("concurrently-reset-password").unwrap();
        sqlx::query("UPDATE users SET password_hash = ? WHERE id = ?")
            .bind(&actual).bind(alice).execute(&fixture.state.db).await.unwrap();
        let token = hash_token(&extract_token_from_headers(&alice_headers).unwrap());
        assert_eq!(commit_initial_password(&fixture.state, alice, &token, &expected, &attempted).await.unwrap_err().status(), StatusCode::CONFLICT);
        let stored: String = sqlx::query_scalar("SELECT password_hash FROM users WHERE id = ?")
            .bind(alice).fetch_one(&fixture.state.db).await.unwrap();
        assert!(stored == actual);
        assert!(fixture.state.authenticate(&alice_headers).await.is_ok());
        assert!(fixture.state.authenticate(&bob_headers).await.is_ok());
    }

    #[tokio::test]
    async fn initial_password_change_rejects_a_login_that_previously_verified_the_old_hash() {
        let fixture = Fixture::new().await;
        let id = fixture.friend("friend@example.invalid", INITIAL_FRIEND_PASSWORD).await;
        let (headers, _) = fixture.login("friend@example.invalid", INITIAL_FRIEND_PASSWORD).await;
        let user = fixture.state.authenticate(&headers).await.unwrap();
        let previously_verified: String = sqlx::query_scalar("SELECT password_hash FROM users WHERE id = ?")
            .bind(id).fetch_one(&fixture.state.db).await.unwrap();
        body(fixture.request("POST", "/api/auth/initial-password", headers.clone(), json!({
            "new_password":"friend-new-password"
        })).await, StatusCode::OK).await;
        let stale_token_hash = hash_token(&crate::generate_session_token());
        let response = persist_login_session(&fixture.state, &user, &previously_verified, &stale_token_hash, now_unix(), now_unix()+600).await.unwrap_err();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        let stale_sessions: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM sessions WHERE token_hash = ?")
            .bind(stale_token_hash).fetch_one(&fixture.state.db).await.unwrap();
        assert_eq!(stale_sessions, 0);
        assert!(fixture.state.authenticate(&headers).await.is_ok());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn initial_password_concurrent_cas_changes_once_and_keeps_only_winners_session() {
        let fixture = Fixture::new().await;
        let user = fixture.friend("friend@example.invalid", INITIAL_FRIEND_PASSWORD).await;
        let (first_headers, _) = fixture.login("friend@example.invalid", INITIAL_FRIEND_PASSWORD).await;
        let (second_headers, _) = fixture.login("friend@example.invalid", INITIAL_FRIEND_PASSWORD).await;
        let expected: String = sqlx::query_scalar("SELECT password_hash FROM users WHERE id = ?")
            .bind(user).fetch_one(&fixture.state.db).await.unwrap();
        let first_hash = hash_password("first-new-password").unwrap();
        let second_hash = hash_password("second-new-password").unwrap();
        let first_token = hash_token(&extract_token_from_headers(&first_headers).unwrap());
        let second_token = hash_token(&extract_token_from_headers(&second_headers).unwrap());
        let barrier = Arc::new(tokio::sync::Barrier::new(2));
        let (first_state, second_state) = (fixture.state.clone(), fixture.state.clone());
        let (first_expected, second_expected) = (expected.clone(), expected);
        let (first_new, second_new) = (first_hash.clone(), second_hash.clone());
        let first_barrier = barrier.clone();
        let first = tokio::spawn(async move {
            first_barrier.wait().await;
            commit_initial_password(&first_state, user, &first_token, &first_expected, &first_new).await
        });
        let second = tokio::spawn(async move {
            barrier.wait().await;
            commit_initial_password(&second_state, user, &second_token, &second_expected, &second_new).await
        });
        let (first, second) = (first.await.unwrap(), second.await.unwrap());
        assert_ne!(first.is_ok(), second.is_ok());
        let stored: String = sqlx::query_scalar("SELECT password_hash FROM users WHERE id = ?")
            .bind(user).fetch_one(&fixture.state.db).await.unwrap();
        let (winner_headers, loser_headers, winner_hash) = if first.is_ok() {
            assert_eq!(second.unwrap_err().status(), StatusCode::CONFLICT);
            (first_headers, second_headers, first_hash)
        } else {
            assert_eq!(first.unwrap_err().status(), StatusCode::CONFLICT);
            (second_headers, first_headers, second_hash)
        };
        assert!(stored == winner_hash);
        assert!(!verify_password(INITIAL_FRIEND_PASSWORD, &stored));
        assert!(fixture.state.authenticate(&winner_headers).await.is_ok());
        assert_eq!(fixture.state.authenticate(&loser_headers).await.unwrap_err().status(), StatusCode::UNAUTHORIZED);
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM sessions WHERE user_id = ?")
            .bind(user).fetch_one(&fixture.state.db).await.unwrap();
        assert_eq!(count, 1);
    }
}
