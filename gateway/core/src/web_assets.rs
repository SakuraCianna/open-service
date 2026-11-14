use axum::{
    extract::Request,
    http::{header, HeaderValue, Method, StatusCode, Uri},
    middleware::{self, Next},
    response::Response,
    Router,
};
use std::path::Path;
use tower_http::services::ServeDir;

const IMMUTABLE: &str = "public, max-age=31536000, immutable";

/// Keep these headers confined to the static fallback; API and media routes own theirs.
pub fn service(web_dist: &Path) -> Router {
    Router::new()
        .nest_service(
            "/assets",
            ServeDir::new(web_dist.join("assets"))
                .precompressed_br()
                .precompressed_gzip(),
        )
        .nest_service("/fonts", ServeDir::new(web_dist.join("fonts")))
        .fallback_service(
            ServeDir::new(web_dist)
                .precompressed_br()
                .precompressed_gzip(),
        )
        .layer(middleware::from_fn(static_headers))
}

fn portal_page(path: &str) -> bool {
    if matches!(path, "/" | "/applio" | "/applio/") {
        return true;
    }
    ["/watch/", "/s/"].iter().any(|prefix| {
        path.strip_prefix(prefix).is_some_and(|token| {
            let token = token.strip_suffix('/').unwrap_or(token);
            !token.is_empty()
                && token
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
        })
    })
}

fn immutable_path(path: &str) -> bool {
    let lower_path = path.to_ascii_lowercase();
    if lower_path.ends_with(".html") || lower_path.ends_with(".htm") {
        return false;
    }
    if path.starts_with("/assets/") {
        return true;
    }
    let Some(font) = path
        .strip_prefix("/fonts/")
        .and_then(|p| p.rsplit('/').next())
    else {
        return false;
    };
    let Some(stem) = font.strip_suffix(".woff2") else {
        return false;
    };
    // Google Fonts uses a long opaque version identifier, with optional subset suffixes.
    stem.len() >= 32
        && stem
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

async fn static_headers(mut request: Request, next: Next) -> Response {
    let range = request.headers().contains_key(header::RANGE);
    let immutable = !range && immutable_path(request.uri().path());
    if range {
        request.headers_mut().remove(header::ACCEPT_ENCODING);
    }
    if matches!(request.method(), &Method::GET | &Method::HEAD)
        && portal_page(request.uri().path())
    {
        // Only application pages use the SPA document; missing resources keep their real 404.
        *request.uri_mut() = Uri::from_static("/index.html");
    }
    let mut response = next.run(request).await;
    let html = response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.starts_with("text/html"));
    let cache_control = if immutable
        && !html
        && matches!(response.status(), StatusCode::OK | StatusCode::NOT_MODIFIED)
    {
        IMMUTABLE
    } else {
        "no-cache"
    };
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static(cache_control),
    );
    response
        .headers_mut()
        .append(header::VARY, HeaderValue::from_static("Accept-Encoding"));
    response
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{routing::get, Json};
    use serde_json::json;
    use tokio::{fs, net::TcpListener, task::JoinHandle};

    const RAW: &str = "console.log(\"static payload\");\n";
    const GZIP: &[u8] = &[
        31, 139, 8, 0, 0, 0, 0, 0, 0, 10, 75, 206, 207, 43, 206, 207, 73, 213, 203, 201, 79, 215,
        80, 42, 46, 73, 44, 201, 76, 86, 40, 72, 172, 204, 201, 79, 76, 81, 210, 180, 230, 74, 30,
        149, 30, 94, 210, 0, 62, 59, 87, 45, 240, 1, 0, 0,
    ];
    const BROTLI: &[u8] = &[
        27, 239, 1, 248, 141, 147, 92, 245, 101, 152, 219, 216, 250, 46, 59, 205, 47, 4, 29, 193,
        110, 165, 176, 147, 133, 208, 66, 96, 186, 192, 11, 59, 186, 180, 179, 196, 133, 91, 60,
        189, 163, 65, 5,
    ];
    const HASH_FONT: &str =
        "/fonts/google-sans/4UasrENHsxJlGDuGo1OIlJfC6l_24rlCK1Yo_Iqcsih3SA.woff2";

    struct Fixture {
        root: std::path::PathBuf,
        base: String,
        server: JoinHandle<()>,
    }

    impl Fixture {
        async fn start() -> Self {
            let root = crate::storage::test_dir("web-assets").await;
            for directory in ["assets", "fonts/google-sans"] {
                crate::storage::ensure_safe_dir(&root, directory)
                    .await
                    .unwrap();
            }
            fs::write(
                root.join("index.html"),
                "<!doctype html><title>Portal</title>",
            )
            .await
            .unwrap();
            fs::write(root.join("assets/app-12345678.js"), RAW.repeat(16))
                .await
                .unwrap();
            fs::write(root.join("assets/app-12345678.js.gz"), GZIP)
                .await
                .unwrap();
            fs::write(root.join("assets/app-12345678.js.br"), BROTLI)
                .await
                .unwrap();
            fs::write(root.join(HASH_FONT.trim_start_matches('/')), b"wOF2font")
                .await
                .unwrap();
            fs::write(root.join("fonts/plain.woff2"), b"wOF2plain")
                .await
                .unwrap();
            fs::write(
                root.join("assets/page.HTML"),
                "<!doctype html><title>Page</title>",
            )
            .await
            .unwrap();
            let app = Router::new()
                .route("/api/example", get(|| async { Json(json!({"ok": true})) }))
                .route("/applio/gradio/file", get(|| async { "private media" }))
                .route(
                    "/api/drive/stream",
                    get(|| async {
                        (
                            StatusCode::PARTIAL_CONTENT,
                            [
                                (header::CACHE_CONTROL, "private, no-store"),
                                (header::CONTENT_RANGE, "bytes 0-6/11"),
                            ],
                            "drive m",
                        )
                    }),
                )
                .fallback_service(service(&root));
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let base = format!("http://{}", listener.local_addr().unwrap());
            let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
            Self { root, base, server }
        }

        async fn close(self) {
            self.server.abort();
            let _ = self.server.await;
            fs::remove_dir_all(self.root).await.unwrap();
        }
    }

    #[tokio::test]
    async fn negotiates_precompressed_assets_and_revalidates() {
        let fixture = Fixture::start().await;
        let client = reqwest::Client::new();
        let url = format!("{}/assets/app-12345678.js", fixture.base);
        for (encoding, expected) in [("br", BROTLI), ("gzip", GZIP)] {
            let response = client
                .get(&url)
                .header("Accept-Encoding", encoding)
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            assert_eq!(response.headers()[header::CONTENT_ENCODING], encoding);
            assert_eq!(response.headers()[header::CACHE_CONTROL], IMMUTABLE);
            assert_eq!(response.headers()[header::VARY], "Accept-Encoding");
            let modified = response.headers()[header::LAST_MODIFIED].clone();
            assert_eq!(response.bytes().await.unwrap().as_ref(), expected);
            let unchanged = client
                .get(&url)
                .header("Accept-Encoding", encoding)
                .header("If-Modified-Since", modified)
                .send()
                .await
                .unwrap();
            assert_eq!(unchanged.status(), StatusCode::NOT_MODIFIED);
            assert_eq!(unchanged.headers()[header::CACHE_CONTROL], IMMUTABLE);
            assert_eq!(unchanged.headers()[header::VARY], "Accept-Encoding");
        }
        let plain = client
            .get(&url)
            .header("Accept-Encoding", "br;q=0, gzip;q=0")
            .send()
            .await
            .unwrap();
        assert!(!plain.headers().contains_key(header::CONTENT_ENCODING));
        assert_eq!(plain.text().await.unwrap(), RAW.repeat(16));
        fixture.close().await;
    }

    #[tokio::test]
    async fn caches_only_versioned_assets_and_revalidates_html() {
        let fixture = Fixture::start().await;
        let client = reqwest::Client::new();
        for path in [
            "/",
            "/watch/ABC",
            "/index.html",
            "/assets/page.HTML",
            "/fonts/plain.woff2",
            "/assets/missing.js",
        ] {
            let response = client
                .get(format!("{}{path}", fixture.base))
                .send()
                .await
                .unwrap();
            assert_eq!(
                response.headers()[header::CACHE_CONTROL],
                "no-cache",
                "{path}"
            );
        }
        let font = client
            .get(format!("{}{HASH_FONT}", fixture.base))
            .send()
            .await
            .unwrap();
        assert_eq!(font.headers()[header::CACHE_CONTROL], IMMUTABLE);
        let html = client
            .get(format!("{}/index.html", fixture.base))
            .send()
            .await
            .unwrap();
        let modified = html.headers()[header::LAST_MODIFIED].clone();
        let unchanged = client
            .get(format!("{}/index.html", fixture.base))
            .header("If-Modified-Since", modified)
            .send()
            .await
            .unwrap();
        assert_eq!(unchanged.status(), StatusCode::NOT_MODIFIED);
        assert_eq!(unchanged.headers()[header::CACHE_CONTROL], "no-cache");
        fixture.close().await;
    }

    #[tokio::test]
    async fn portal_pages_refresh_successfully_without_hiding_missing_resources() {
        let fixture = Fixture::start().await;
        let client = reqwest::Client::new();
        for path in [
            "/",
            "/applio",
            "/applio/",
            "/watch/ABC",
            "/watch/ABC/",
            "/s/share-token",
            "/s/share-token/",
        ] {
            let response = client
                .get(format!("{}{path}?entry=refresh", fixture.base))
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK, "{path}");
            assert!(response.headers()[header::CONTENT_TYPE]
                .to_str()
                .unwrap()
                .starts_with("text/html"));
            assert_eq!(response.headers()[header::CACHE_CONTROL], "no-cache");
            assert!(response
                .text()
                .await
                .unwrap()
                .contains("<title>Portal</title>"));
            let response = client
                .head(format!("{}{path}", fixture.base))
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK, "HEAD {path}");
            assert!(response.bytes().await.unwrap().is_empty());
        }
        for path in [
            "/api/missing",
            "/api/applio/missing",
            "/internal/missing",
            "/unknown-page",
            "/applio/missing.js",
            "/applio/gradio/",
            "/watch/missing.js",
            "/s/missing.css",
            "/assets/missing.js",
            "/assets/missing.css",
            "/missing.js",
            "/missing.css",
            "/fonts/missing.woff2",
            "/watch/ABC/missing",
            "/s/share-token/missing",
        ] {
            let response = client
                .get(format!("{}{path}", fixture.base))
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::NOT_FOUND, "{path}");
            assert!(
                !response
                    .headers()
                    .get(header::CONTENT_TYPE)
                    .is_some_and(|value| value.to_str().unwrap().starts_with("text/html")),
                "{path}"
            );
            assert!(
                !response
                    .text()
                    .await
                    .unwrap()
                    .contains("<title>Portal</title>"),
                "{path}"
            );
        }
        let response = client
            .post(format!("{}/applio", fixture.base))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::METHOD_NOT_ALLOWED);
        fixture.close().await;
    }

    #[tokio::test]
    async fn range_and_dynamic_routes_keep_their_original_bytes_and_headers() {
        let fixture = Fixture::start().await;
        let client = reqwest::Client::new();
        let range = client
            .get(format!("{}/assets/app-12345678.js", fixture.base))
            .header("Accept-Encoding", "br,gzip")
            .header("Range", "bytes=0-6")
            .send()
            .await
            .unwrap();
        assert_eq!(range.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(range.headers()[header::CACHE_CONTROL], "no-cache");
        assert!(!range.headers().contains_key(header::CONTENT_ENCODING));
        assert_eq!(range.text().await.unwrap(), "console");
        for path in ["/api/example", "/applio/gradio/file"] {
            let response = client
                .get(format!("{}{path}", fixture.base))
                .header("Accept-Encoding", "br,gzip")
                .header("Range", "bytes=0-6")
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            assert!(!response.headers().contains_key(header::CONTENT_ENCODING));
            assert!(!response.headers().contains_key(header::CACHE_CONTROL));
            assert!(!response.headers().contains_key(header::VARY));
        }
        let drive = client
            .get(format!("{}/api/drive/stream", fixture.base))
            .header("Accept-Encoding", "br,gzip")
            .header("Range", "bytes=0-6")
            .send()
            .await
            .unwrap();
        assert_eq!(drive.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(drive.headers()[header::CACHE_CONTROL], "private, no-store");
        assert_eq!(drive.headers()[header::CONTENT_RANGE], "bytes 0-6/11");
        assert!(!drive.headers().contains_key(header::CONTENT_ENCODING));
        assert!(!drive.headers().contains_key(header::VARY));
        assert_eq!(drive.text().await.unwrap(), "drive m");
        fixture.close().await;
    }
}
