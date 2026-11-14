use std::{sync::{Arc, OnceLock}, time::Duration};

use axum::{
    body::Body,
    extract::{Request, State},
    http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode},
    response::Response,
    routing::{any, get, post},
    Json, Router,
};
use serde_json::json;

use crate::{err_resp, AppState, SessionUser};

pub const CONVERT_PREFIX: &str = "/toolbox/convert";
pub const DATA_PREFIX: &str = "/toolbox/data";

pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route(CONVERT_PREFIX, any(convert))
        .route("/toolbox/convert/", any(convert))
        .route("/toolbox/convert/*path", any(convert))
        .route(DATA_PREFIX, get(data).head(data))
        .route("/toolbox/data/", get(data).head(data))
        .route("/toolbox/data/*path", get(data).head(data))
        .route("/api/toolbox/apps", get(health))
        .route("/api/toolbox/convert/save", post(crate::toolbox_conversion::save))
}

pub fn client() -> reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_gzip()
        .no_brotli()
        .no_deflate()
        .no_zstd()
        .build()
        .expect("Failed to create toolbox proxy client")).clone()
}

pub fn check_origin(state: &AppState, headers: &HeaderMap) -> Result<(), Response> {
    let Some(origin) = headers.get(header::ORIGIN) else { return Ok(()); };
    let origin = origin.to_str().ok().and_then(|value| reqwest::Url::parse(value).ok())
        .filter(|url| matches!(url.scheme(), "http" | "https") && url.host_str().is_some()
            && url.username().is_empty() && url.password().is_none() && url.path() == "/"
            && url.query().is_none() && url.fragment().is_none())
        .ok_or_else(|| err_resp(StatusCode::FORBIDDEN, "请从门户内提交操作"))?;
    let configured = reqwest::Url::parse(&state.smtp.public_base_url)
        .is_ok_and(|url| url.origin() == origin.origin());
    let same_host = headers.get(header::HOST).and_then(|value| value.to_str().ok())
        .and_then(|host| reqwest::Url::parse(&format!("{}://{host}", origin.scheme())).ok())
        .is_some_and(|url| url.origin() == origin.origin());
    if configured || same_host { Ok(()) } else {
        Err(err_resp(StatusCode::FORBIDDEN, "请从门户内提交操作"))
    }
}

pub fn trusted_request(
    client: &reqwest::Client,
    method: reqwest::Method,
    url: &str,
    user: &SessionUser,
) -> reqwest::RequestBuilder {
    client.request(method, url)
        .header("x-open-service-locale", crate::i18n::current().as_str())
        .header("x-open-service-user-id", user.id.to_string())
        .header("x-open-service-storage-dir", &user.storage_dir)
}

fn hop_header(name: &HeaderName, headers: &HeaderMap) -> bool {
    matches!(name.as_str(), "connection" | "keep-alive" | "proxy-authenticate"
        | "proxy-authorization" | "te" | "trailer" | "transfer-encoding" | "upgrade")
        || headers.get_all(header::CONNECTION).iter().any(|value| value.to_str().is_ok_and(|value|
            value.split(',').any(|token| token.trim().eq_ignore_ascii_case(name.as_str()))))
}

fn location(value: &HeaderValue, target: &str, prefix: &str) -> HeaderValue {
    let rewritten = (|| {
        let upstream = reqwest::Url::parse(target).ok()?;
        let resolved = upstream.join(value.to_str().ok()?).ok()?;
        if resolved.origin() != upstream.origin() { return None; }
        let path = resolved.path();
        let path = if path == prefix || path.starts_with(&format!("{prefix}/")) {
            path.to_string()
        } else { format!("{prefix}{path}") };
        let query = resolved.query().map(|part| format!("?{part}")).unwrap_or_default();
        let fragment = resolved.fragment().map(|part| format!("#{part}")).unwrap_or_default();
        HeaderValue::from_str(&format!("{path}{query}{fragment}")).ok()
    })();
    rewritten.unwrap_or_else(|| value.clone())
}

async fn convert(State(state): State<Arc<AppState>>, req: Request) -> Result<Response, Response> {
    proxy(state.clone(), req, &state.convertx_internal_url, CONVERT_PREFIX).await
}

async fn data(State(state): State<Arc<AppState>>, req: Request) -> Result<Response, Response> {
    proxy(state.clone(), req, &state.it_tools_internal_url, DATA_PREFIX).await
}

async fn proxy(state: Arc<AppState>, req: Request, base: &str, prefix: &str) -> Result<Response, Response> {
    let user = state.require_service(req.headers(), "toolbox").await?;
    if !matches!(req.method(), &Method::GET | &Method::HEAD | &Method::OPTIONS) {
        check_origin(&state, req.headers())?;
    }
    if req.uri().path() == prefix && matches!(req.method(), &Method::GET | &Method::HEAD) {
        let query = req.uri().query().map(|part| format!("?{part}")).unwrap_or_default();
        return Ok(Response::builder().status(StatusCode::TEMPORARY_REDIRECT)
            .header(header::LOCATION, format!("{prefix}/{query}"))
            .body(Body::empty()).unwrap());
    }
    let target = format!("{}{}", base.trim_end_matches('/'),
        req.uri().path_and_query().map(|part| part.as_str()).unwrap_or(req.uri().path()));
    let method = reqwest::Method::from_bytes(req.method().as_str().as_bytes()).unwrap();
    let client = client();
    let mut upstream = trusted_request(&client, method, &target, &user);
    let public = reqwest::Url::parse(&state.smtp.public_base_url)
        .map_err(|_| err_resp(StatusCode::SERVICE_UNAVAILABLE, "门户地址配置无效"))?;
    let origin = public.origin().ascii_serialization();
    let (_, host) = origin.split_once("://")
        .ok_or_else(|| err_resp(StatusCode::SERVICE_UNAVAILABLE, "门户地址配置无效"))?;
    upstream = upstream.header("x-forwarded-host", host).header("x-forwarded-proto", public.scheme());
    let range = req.headers().contains_key(header::RANGE);
    for (name, value) in req.headers() {
        if hop_header(name, req.headers()) || (range && name == header::ACCEPT_ENCODING) { continue; }
        if matches!(name.as_str(), "content-type" | "content-length" | "accept" | "accept-encoding"
            | "range" | "if-range" | "if-none-match" | "if-modified-since" | "last-event-id"
            | "origin" | "hx-request" | "hx-target" | "hx-current-url" | "hx-trigger") {
            upstream = upstream.header(name, value);
        }
    }
    if range { upstream = upstream.header(header::ACCEPT_ENCODING, "identity"); }
    let response = upstream.body(reqwest::Body::wrap_stream(req.into_body().into_data_stream()))
        .send().await.map_err(|_| err_resp(StatusCode::SERVICE_UNAVAILABLE,
            if prefix == CONVERT_PREFIX { "格式转换暂时不可用，请重试" } else { "数据工具暂时不可用，请重试" }))?;
    let status = StatusCode::from_u16(response.status().as_u16()).unwrap();
    let mut result = Response::builder().status(status);
    let private_page = prefix == CONVERT_PREFIX && response.headers().get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok()).is_some_and(|value|
            value.starts_with("text/html") || value.starts_with("application/json"));
    for (name, value) in response.headers() {
        if hop_header(name, response.headers()) || name == header::SET_COOKIE { continue; }
        if private_page && name == header::CACHE_CONTROL { continue; }
        result = result.header(name, if name == header::LOCATION { location(value, &target, prefix) } else { value.clone() });
    }
    if private_page { result = result.header(header::CACHE_CONTROL, "private, no-store"); }
    Ok(result.body(Body::from_stream(response.bytes_stream())).unwrap())
}

async fn health(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Result<Json<serde_json::Value>, Response> {
    state.require_service(&headers, "toolbox").await?;
    let probe = |url: String| async move {
        client().get(url).timeout(Duration::from_secs(3)).send().await
            .is_ok_and(|response| response.status().is_success())
    };
    let (convert, data) = tokio::join!(
        probe(format!("{}{CONVERT_PREFIX}/healthcheck", state.convertx_internal_url.trim_end_matches('/'))),
        probe(format!("{}/healthz", state.it_tools_internal_url.trim_end_matches('/'))),
    );
    Ok(Json(json!({"convert":{"available":convert},"data":{"available":data}})))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::Uri;

    async fn server(router: Router) -> (String, tokio::task::JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        (base, task)
    }

    #[tokio::test]
    async fn toolbox_proxy_requires_portal_auth_and_replaces_all_client_identity() {
        async fn worker(headers: HeaderMap, uri: Uri) -> Json<serde_json::Value> {
            Json(json!({"path":uri.to_string(),
                "id":headers.get("x-open-service-user-id").unwrap().to_str().unwrap(),
                "storage":headers.get("x-open-service-storage-dir").unwrap().to_str().unwrap(),
                "locale":headers.get("x-open-service-locale").unwrap().to_str().unwrap(),
                "cookie":headers.contains_key(header::COOKIE),"authorization":headers.contains_key(header::AUTHORIZATION)}))
        }
        let (upstream, worker_task) = server(Router::new().fallback(worker)).await;
        let mut state = crate::tests::test_state().await;
        Arc::get_mut(&mut state).unwrap().convertx_internal_url = upstream.clone();
        Arc::get_mut(&mut state).unwrap().it_tools_internal_url = upstream;
        let auth = crate::tests::authenticated_headers(&state).await;
        let user = state.authenticate(&auth).await.unwrap();
        let (base, task) = server(routes().layer(axum::middleware::from_fn(crate::i18n::public_middleware)).with_state(state.clone())).await;
        let http = client();
        for path in [CONVERT_PREFIX, "/toolbox/convert/", DATA_PREFIX, "/toolbox/data/", "/api/toolbox/apps"] {
            assert_eq!(http.get(format!("{base}{path}")).send().await.unwrap().status(), StatusCode::UNAUTHORIZED);
        }
        let response = http.get(format!("{base}{CONVERT_PREFIX}?job=a%2Fb"))
            .headers(auth.clone()).send().await.unwrap();
        assert_eq!(response.status(), StatusCode::TEMPORARY_REDIRECT);
        assert_eq!(response.headers()[header::LOCATION], "/toolbox/convert/?job=a%2Fb");
        for prefix in [CONVERT_PREFIX, DATA_PREFIX] {
            let response = http.get(format!("{base}{prefix}/asset?file=a%2Fb"))
                .headers(auth.clone()).header("x-open-service-user-id", "999")
                .header("x-open-service-storage-dir", "../other")
                .header(header::COOKIE, "os_session=client-cookie; os_locale=en")
                .header("x-open-service-locale", "zh-CN").send().await.unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            let record: serde_json::Value = response.json().await.unwrap();
            assert_eq!(record["path"], format!("{prefix}/asset?file=a%2Fb"));
            assert_eq!(record["id"], user.id.to_string());
            assert_eq!(record["storage"], user.storage_dir);
            assert_eq!(record["locale"], "en");
            assert_eq!(record["cookie"], false);
            assert_eq!(record["authorization"], false);
        }
        let denied = http.post(format!("{base}{CONVERT_PREFIX}/upload")).headers(auth.clone())
            .header(header::ORIGIN, "https://outside.example").send().await.unwrap();
        assert_eq!(denied.status(), StatusCode::FORBIDDEN);
        let allowed = http.post(format!("{base}{CONVERT_PREFIX}/upload")).headers(auth)
            .header(header::ORIGIN, &base).send().await.unwrap();
        assert_eq!(allowed.status(), StatusCode::OK);
        task.abort(); worker_task.abort();
        tokio::fs::remove_dir_all(&state.storage_root).await.unwrap();
    }

    #[tokio::test]
    async fn toolbox_proxy_preserves_ranges_redirects_and_streams_without_cookie_leaks() {
        use futures_util::stream;
        async fn worker(headers: HeaderMap, uri: Uri) -> Response {
            if uri.path().ends_with("/redirect") {
                return Response::builder().status(StatusCode::FOUND)
                    .header(header::LOCATION, "/toolbox/convert/history?job=a%2Fb")
                    .header(header::SET_COOKIE, "os_session=wrong; Path=/")
                    .body(Body::empty()).unwrap();
            }
            assert_eq!(headers[header::RANGE], "bytes=1-3");
            assert_eq!(headers[header::ACCEPT_ENCODING], "identity");
            Response::builder().status(StatusCode::PARTIAL_CONTENT)
                .header(header::CONTENT_RANGE, "bytes 1-3/6")
                .body(Body::from_stream(stream::iter([
                    Ok::<_, std::io::Error>("bc"), Ok("d")
                ]))).unwrap()
        }
        let (upstream, worker_task) = server(Router::new().fallback(worker)).await;
        let mut state = crate::tests::test_state().await;
        Arc::get_mut(&mut state).unwrap().convertx_internal_url = upstream;
        let auth = crate::tests::authenticated_headers(&state).await;
        let (base, task) = server(routes().with_state(state.clone())).await;
        let response = client().get(format!("{base}{CONVERT_PREFIX}/redirect"))
            .headers(auth.clone()).send().await.unwrap();
        assert_eq!(response.status(), StatusCode::FOUND);
        assert_eq!(response.headers()[header::LOCATION], "/toolbox/convert/history?job=a%2Fb");
        assert!(!response.headers().contains_key(header::SET_COOKIE));
        let response = client().get(format!("{base}{CONVERT_PREFIX}/download"))
            .headers(auth).header(header::RANGE, "bytes=1-3").header(header::ACCEPT_ENCODING, "gzip")
            .send().await.unwrap();
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(response.headers()[header::CONTENT_RANGE], "bytes 1-3/6");
        assert!(!response.headers().contains_key(header::CONTENT_ENCODING));
        assert_eq!(response.text().await.unwrap(), "bcd");
        task.abort(); worker_task.abort();
        tokio::fs::remove_dir_all(&state.storage_root).await.unwrap();
    }
}
