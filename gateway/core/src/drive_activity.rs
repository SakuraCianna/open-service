use axum::http::{Method, StatusCode, Uri};

use crate::{AppState, SessionUser};

pub fn record_success(
    state: &AppState,
    user: &SessionUser,
    method: &Method,
    uri: &Uri,
    status: StatusCode,
) {
    if !status.is_success() {
        return;
    }
    if let Some(task) = activity(method, uri) {
        state.record_activity(&user.email, "drive", task);
    }
}

fn activity(method: &Method, uri: &Uri) -> Option<&'static str> {
    let segments: Vec<_> = uri.path().split('/').collect();
    match (method.as_str(), segments.as_slice()) {
        ("POST", ["", "api", "drive", "mkdir"]) => Some("创建了网盘文件夹"),
        ("POST", ["", "api", "drive", "rename"]) => Some("重命名了网盘文件"),
        ("POST", ["", "api", "drive", "copy"]) => Some("复制文件到个人网盘"),
        ("DELETE", ["", "api", "drive", "item"]) if !is_import_cleanup(uri) => Some("已将网盘文件移入回收站"),
        ("POST", ["", "api", "drive", "trash", id, "restore"]) if !id.is_empty() => Some("恢复了回收站文件"),
        ("DELETE", ["", "api", "drive", "trash", id]) if !id.is_empty() => Some("永久删除了回收站文件"),
        ("DELETE", ["", "api", "drive", "trash"]) => Some("清空了回收站"),
        ("GET", ["", "api", "drive", "archive"]) => Some("开始打包下载网盘文件"),
        ("POST", ["", "api", "drive", "upload", "init"]) => Some("准备上传网盘文件"),
        ("PUT", ["", "api", "drive", "upload", "chunk", upload_id, index])
            if !upload_id.is_empty() && !index.is_empty() =>
        {
            Some("正在上传网盘文件分片")
        }
        ("POST", ["", "api", "drive", "upload", "complete", upload_id])
            if !upload_id.is_empty() =>
        {
            Some("已完成网盘文件上传")
        }
        ("POST", ["", "api", "drive", "shares"]) => Some("创建了文件分享链接"),
        ("DELETE", ["", "api", "drive", "shares", token]) if !token.is_empty() => {
            Some("撤销了文件分享链接")
        }
        ("GET", ["", "api", "drive", "download"]) if !is_inline(uri) => {
            // Upstream headers confirm that the transfer started, not that its body completed.
            Some("开始下载网盘文件")
        }
        _ => None,
    }
}

fn is_inline(uri: &Uri) -> bool {
    let mut url = reqwest::Url::parse("http://drive.invalid/").expect("fixed URL is valid");
    url.set_query(uri.query());
    url.query_pairs()
        .any(|(key, value)| key == "inline" && value.parse::<u8>() == Ok(1))
}

fn is_import_cleanup(uri: &Uri) -> bool {
    let mut url = reqwest::Url::parse("http://drive.invalid/").expect("fixed URL is valid");
    url.set_query(uri.query());
    url.query_pairs().any(|(key, value)| key == "path" && value.starts_with(".applio-imports/"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        body::{to_bytes, Body},
        extract::{Request, State},
        http::{header, HeaderMap},
        response::{IntoResponse, Response},
        routing::{any, post},
        Json, Router,
    };
    use serde_json::json;
    use std::{
        path::PathBuf,
        sync::{
            atomic::{AtomicU16, Ordering},
            Arc, Mutex,
        },
        time::Duration,
    };
    use tokio::{net::TcpListener, task::JoinHandle};

    #[derive(Clone)]
    struct ObservedRequest {
        headers: HeaderMap,
        body: Vec<u8>,
    }

    struct MockDrive {
        status: AtomicU16,
        requests: Mutex<Vec<ObservedRequest>>,
    }

    async fn mock_drive(State(mock): State<Arc<MockDrive>>, request: Request) -> Response {
        let public_share = request.uri().path().starts_with("/api/public/share/");
        let headers = request.headers().clone();
        let body = to_bytes(request.into_body(), 64 * 1024).await.unwrap();
        mock.requests.lock().unwrap().push(ObservedRequest {
            headers,
            body: body.to_vec(),
        });
        let status = StatusCode::from_u16(mock.status.load(Ordering::SeqCst)).unwrap();
        if public_share {
            return (
                status,
                Json(json!({
                    "filename": "shared.txt", "owner_email": "owner@example.test", "file_size": 11
                })),
            )
                .into_response();
        }
        let mut response = Response::builder()
            .status(status)
            .header(header::CACHE_CONTROL, "private, no-store")
            .header("x-upstream-fixture", "drive");
        if status == StatusCode::PARTIAL_CONTENT {
            response = response.header(header::CONTENT_RANGE, "bytes 0-6/11");
        }
        response.body(Body::from("drive m")).unwrap()
    }

    struct Fixture {
        state: Arc<AppState>,
        mock: Arc<MockDrive>,
        base: String,
        headers: HeaderMap,
        user: SessionUser,
        root: PathBuf,
        servers: Vec<JoinHandle<()>>,
        client: reqwest::Client,
    }

    impl Fixture {
        async fn start(broken_upstream: bool) -> Self {
            let mock = Arc::new(MockDrive {
                status: AtomicU16::new(200),
                requests: Mutex::new(Vec::new()),
            });
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let upstream_url = format!("http://{}", listener.local_addr().unwrap());
            let upstream_app = Router::new().fallback(mock_drive).with_state(mock.clone());
            let upstream_server = tokio::spawn(async move {
                axum::serve(listener, upstream_app).await.unwrap();
            });
            let client = reqwest::Client::builder()
                .no_proxy()
                .connect_timeout(Duration::from_secs(1))
                .timeout(Duration::from_secs(5))
                .build()
                .unwrap();
            let mut state = crate::tests::test_state().await;
            let mutable = Arc::get_mut(&mut state).unwrap();
            mutable.drive_internal_url = if broken_upstream {
                "http://127.0.0.1:0".into()
            } else {
                upstream_url
            };
            mutable.http_client = client.clone();
            let created = sqlx::query("INSERT INTO users(email,storage_dir,password_hash,role,quota_gb,is_active,created_at) VALUES('activity-user@example.test','activity-user','unused-test-hash','user',1,1,?)")
                .bind(crate::now_unix()).execute(&state.db).await.unwrap();
            let token = crate::generate_session_token();
            sqlx::query("INSERT INTO sessions(token_hash,user_id,email,role,created_at,expires_at,last_seen_at) VALUES(?,?,'activity-user@example.test','user',?,?,?)")
                .bind(crate::hash_token(&token)).bind(created.last_insert_rowid())
                .bind(crate::now_unix()).bind(crate::now_unix()+600).bind(crate::now_unix())
                .execute(&state.db).await.unwrap();
            let mut headers = HeaderMap::new();
            headers.insert(
                header::AUTHORIZATION,
                format!("Bearer {token}").parse().unwrap(),
            );
            let user = state.authenticate(&headers).await.unwrap();
            let root = state.storage_root.clone();
            let core_app = Router::new()
                .route("/api/drive/*path", any(crate::proxy_to_drive))
                .route("/api/public/share/*path", any(crate::proxy_to_drive))
                .route("/internal/activity", post(crate::internal_report_activity))
                .layer(axum::middleware::from_fn(crate::i18n::public_middleware))
                .with_state(state.clone());
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let base = format!("http://{}", listener.local_addr().unwrap());
            let core_server = tokio::spawn(async move {
                axum::serve(listener, core_app).await.unwrap();
            });
            Self {
                state,
                mock,
                base,
                headers,
                user,
                root,
                servers: vec![core_server, upstream_server],
                client,
            }
        }
    }

    #[tokio::test]
    async fn locale_is_validated_before_drive_proxying_without_forwarding_cookies() {
        let fixture = Fixture::start(false).await;
        for (cookie, language, expected) in [("os_locale=en", "zh-CN", "en"), ("os_locale=zh-CN", "en", "zh-CN"), ("os_locale=invalid", "en-GB", "en")] {
            let response = fixture.client.get(format!("{}/api/drive/files", fixture.base))
                .headers(fixture.headers.clone()).header(header::COOKIE, cookie)
                .header(header::ACCEPT_LANGUAGE, language).header("x-open-service-locale", "forged")
                .send().await.unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            let requests = fixture.mock.requests.lock().unwrap();
            let forwarded = &requests.last().unwrap().headers;
            assert_eq!(forwarded["x-open-service-locale"], expected);
            assert!(!forwarded.contains_key(header::COOKIE));
            assert!(!forwarded.contains_key(header::AUTHORIZATION));
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            for server in &self.servers {
                server.abort();
            }
            if self
                .root
                .starts_with(crate::storage::project_root().join("target/test-data"))
                && self
                    .root
                    .file_name()
                    .is_some_and(|name| name.to_string_lossy().starts_with("open-service-test-"))
            {
                let _ = std::fs::remove_dir_all(&self.root);
            }
        }
    }

    #[tokio::test]
    async fn authenticated_proxy_records_success_using_only_the_session_identity() {
        let fixture = Fixture::start(false).await;
        let cases = [
            ("POST", "/api/drive/mkdir", "创建了网盘文件夹"),
            ("POST", "/api/drive/rename", "重命名了网盘文件"),
            ("POST", "/api/drive/copy", "复制文件到个人网盘"),
            (
                "DELETE",
                "/api/drive/item?path=private.txt",
                "已将网盘文件移入回收站",
            ),
            ("POST", "/api/drive/trash/item/restore", "恢复了回收站文件"),
            ("DELETE", "/api/drive/trash/item", "永久删除了回收站文件"),
            ("DELETE", "/api/drive/trash", "清空了回收站"),
            ("GET", "/api/drive/archive?paths=%5B%22file.txt%22%5D", "开始打包下载网盘文件"),
            ("POST", "/api/drive/upload/init", "准备上传网盘文件"),
            (
                "PUT",
                "/api/drive/upload/chunk/0123456789abcdef01234567/0",
                "正在上传网盘文件分片",
            ),
            (
                "POST",
                "/api/drive/upload/complete/0123456789abcdef01234567",
                "已完成网盘文件上传",
            ),
            ("POST", "/api/drive/shares", "创建了文件分享链接"),
            (
                "DELETE",
                "/api/drive/shares/opaque-share-token",
                "撤销了文件分享链接",
            ),
        ];
        let payload =
            json!({"email":"victim@example.test","service_id":"applio","task":"forged activity"});
        for (method, path, expected) in cases {
            fixture.state.active_tasks.clear();
            let response = fixture
                .client
                .request(method.parse().unwrap(), format!("{}{path}", fixture.base))
                .headers(fixture.headers.clone())
                .header("x-auth-email", "victim@example.test")
                .header("x-auth-role", "admin")
                .header("x-auth-storage-dir", "victim")
                .header("x-auth-quota-gb", "700")
                .header(header::COOKIE, "os_session=untrusted-cookie")
                .json(&payload)
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK, "{method} {path}");
            assert_eq!(
                response.headers()[header::CACHE_CONTROL],
                "private, no-store"
            );
            assert_eq!(response.text().await.unwrap(), "drive m");
            assert_eq!(fixture.state.active_tasks.len(), 1);
            let record = fixture.state.active_tasks.get(&fixture.user.email).unwrap();
            assert_eq!(record.email, fixture.user.email);
            assert_eq!(record.service_id, "drive");
            assert_eq!(record.task, expected);
            assert!(!fixture
                .state
                .active_tasks
                .contains_key("victim@example.test"));
            let observed = fixture
                .mock
                .requests
                .lock()
                .unwrap()
                .last()
                .unwrap()
                .clone();
            assert_eq!(observed.headers["x-auth-email"], fixture.user.email);
            assert_eq!(observed.headers["x-auth-role"], fixture.user.role);
            assert_eq!(
                observed.headers["x-auth-storage-dir"],
                fixture.user.storage_dir
            );
            assert_eq!(observed.headers["x-auth-quota-gb"], "1");
            assert!(!observed.headers.contains_key(header::AUTHORIZATION));
            assert!(!observed.headers.contains_key(header::COOKIE));
            assert_eq!(
                serde_json::from_slice::<serde_json::Value>(&observed.body).unwrap(),
                payload
            );
        }
    }

    #[tokio::test]
    async fn failed_requests_and_missing_auth_do_not_record_success() {
        let fixture = Fixture::start(false).await;
        fixture
            .state
            .record_activity(&fixture.user.email, "toolbox", "existing task");
        for status in [400, 401, 403, 404, 409, 413, 416, 500, 502] {
            fixture.mock.status.store(status, Ordering::SeqCst);
            let response = fixture
                .client
                .post(format!("{}/api/drive/mkdir", fixture.base))
                .headers(fixture.headers.clone())
                .json(&json!({"name":"folder"}))
                .send()
                .await
                .unwrap();
            assert_eq!(response.status().as_u16(), status);
            assert_eq!(
                fixture
                    .state
                    .active_tasks
                    .get(&fixture.user.email)
                    .unwrap()
                    .task,
                "existing task"
            );
        }
        let requests_before = fixture.mock.requests.lock().unwrap().len();
        sqlx::query("UPDATE managed_services SET enabled=0 WHERE service_id='drive'")
            .execute(&fixture.state.db)
            .await
            .unwrap();
        let disabled = fixture
            .client
            .post(format!("{}/api/drive/mkdir", fixture.base))
            .headers(fixture.headers.clone())
            .json(&json!({"name":"folder"}))
            .send()
            .await
            .unwrap();
        assert_eq!(disabled.status(), StatusCode::FORBIDDEN);
        assert_eq!(fixture.mock.requests.lock().unwrap().len(), requests_before);
        let response = fixture
            .client
            .post(format!("{}/api/drive/mkdir", fixture.base))
            .header("x-auth-email", "victim@example.test")
            .header("x-auth-role", "admin")
            .json(&json!({"name":"folder"}))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(fixture.mock.requests.lock().unwrap().len(), requests_before);
        assert_eq!(fixture.state.active_tasks.len(), 1);
        assert_eq!(
            fixture
                .state
                .active_tasks
                .get(&fixture.user.email)
                .unwrap()
                .task,
            "existing task"
        );

        let broken = Fixture::start(true).await;
        let response = broken
            .client
            .post(format!("{}/api/drive/mkdir", broken.base))
            .headers(broken.headers.clone())
            .json(&json!({"name":"folder"}))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
        assert!(broken.state.active_tasks.is_empty());
    }

    #[tokio::test]
    async fn polling_and_inline_previews_preserve_activity_while_range_downloads_record_start() {
        let fixture = Fixture::start(false).await;
        fixture
            .state
            .record_activity(&fixture.user.email, "toolbox", "existing task");
        for path in [
            "/api/drive/files",
            "/api/drive/health",
            "/api/drive/shares",
            "/api/drive/search?q=audio",
            "/api/drive/trash",
            "/api/drive/download?path=audio.wav&inline=1",
            "/api/drive/download?path=audio.wav&%69nline=%31",
            "/api/drive/download?path=audio.wav&inline=01",
        ] {
            let response = fixture
                .client
                .get(format!("{}{path}", fixture.base))
                .headers(fixture.headers.clone())
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            assert_eq!(
                fixture
                    .state
                    .active_tasks
                    .get(&fixture.user.email)
                    .unwrap()
                    .task,
                "existing task"
            );
        }
        let cleanup = fixture.client.delete(format!("{}/api/drive/item?path=.applio-imports%2Ff97d9833-0560-4161-9c21-80aeab0b040e", fixture.base))
            .headers(fixture.headers.clone()).send().await.unwrap();
        assert_eq!(cleanup.status(), StatusCode::OK);
        assert_eq!(fixture.state.active_tasks.get(&fixture.user.email).unwrap().task, "existing task");
        fixture.mock.status.store(206, Ordering::SeqCst);
        let response = fixture
            .client
            .get(format!(
                "{}/api/drive/download?path=video.mp4&inline=0",
                fixture.base
            ))
            .headers(fixture.headers.clone())
            .header(header::RANGE, "bytes=0-6")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(response.headers()[header::CONTENT_RANGE], "bytes 0-6/11");
        assert_eq!(
            response.headers()[header::CACHE_CONTROL],
            "private, no-store"
        );
        assert_eq!(response.text().await.unwrap(), "drive m");
        assert_eq!(
            fixture
                .state
                .active_tasks
                .get(&fixture.user.email)
                .unwrap()
                .task,
            "开始下载网盘文件"
        );
    }

    #[tokio::test]
    async fn anonymous_shares_neither_forward_identity_nor_expose_or_replace_activity() {
        let fixture = Fixture::start(false).await;
        fixture
            .state
            .record_activity(&fixture.user.email, "toolbox", "private activity marker");
        for suffix in ["info", "download"] {
            let response = fixture
                .client
                .get(format!(
                    "{}/api/public/share/opaque-token/{suffix}",
                    fixture.base
                ))
                .header("x-auth-email", "victim@example.test")
                .header("x-auth-role", "admin")
                .header(header::AUTHORIZATION, "Bearer forged-session")
                .header(header::COOKIE, "os_session=forged-cookie")
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            let body = response.text().await.unwrap();
            assert!(body.contains("owner@example.test"));
            assert!(!body.contains("private activity marker"));
            assert!(!body.contains("victim@example.test"));
            assert_eq!(fixture.state.active_tasks.len(), 1);
            assert_eq!(
                fixture
                    .state
                    .active_tasks
                    .get(&fixture.user.email)
                    .unwrap()
                    .task,
                "private activity marker"
            );
            let observed = fixture
                .mock
                .requests
                .lock()
                .unwrap()
                .last()
                .unwrap()
                .clone();
            assert!(!observed
                .headers
                .keys()
                .any(|name| name.as_str().starts_with("x-auth-")));
            assert!(!observed.headers.contains_key(header::AUTHORIZATION));
            assert!(!observed.headers.contains_key(header::COOKIE));
        }
    }

    #[tokio::test]
    async fn internal_activity_still_requires_a_session_and_rejects_another_email() {
        let fixture = Fixture::start(false).await;
        let payload =
            json!({"email":"victim@example.test","service_id":"drive","task":"forged activity"});
        let anonymous = fixture
            .client
            .post(format!("{}/internal/activity", fixture.base))
            .header("x-auth-email", "victim@example.test")
            .json(&payload)
            .send()
            .await
            .unwrap();
        assert_eq!(anonymous.status(), StatusCode::UNAUTHORIZED);
        let forged = fixture
            .client
            .post(format!("{}/internal/activity", fixture.base))
            .headers(fixture.headers.clone())
            .json(&payload)
            .send()
            .await
            .unwrap();
        assert_eq!(forged.status(), StatusCode::FORBIDDEN);
        assert!(fixture.state.active_tasks.is_empty());
    }
}
