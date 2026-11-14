//! Request-scoped messages shared by Core and Drive.
use axum::{
    extract::Request,
    http::{header, HeaderMap, HeaderValue, StatusCode},
    middleware::Next,
    response::{IntoResponse, Response},
    Json,
};
use serde_json::{json, Value};
use std::{collections::BTreeMap, sync::OnceLock};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Locale { ZhCn, En }

impl Locale {
    pub fn as_str(self) -> &'static str {
        match self { Self::ZhCn => "zh-CN", Self::En => "en" }
    }
    pub fn parse(value: &str) -> Option<Self> {
        match value { "zh-CN" => Some(Self::ZhCn), "en" => Some(Self::En), _ => None }
    }
}

tokio::task_local! { static REQUEST_LOCALE: Locale; }

pub fn current() -> Locale { REQUEST_LOCALE.try_with(|locale| *locale).unwrap_or(Locale::ZhCn) }

pub async fn scope<F: std::future::Future>(locale: Locale, future: F) -> F::Output {
    REQUEST_LOCALE.scope(locale, future).await
}

pub fn public_locale(headers: &HeaderMap) -> Locale {
    for cookie in headers.get_all(header::COOKIE) {
        if let Ok(cookie) = cookie.to_str() {
            for pair in cookie.split(';') {
                if let Some(("os_locale", value)) = pair.trim().split_once('=') {
                    if let Some(locale) = Locale::parse(value) { return locale; }
                }
            }
        }
    }
    let mut best = None;
    for value in headers.get_all(header::ACCEPT_LANGUAGE) {
        let Ok(value) = value.to_str() else { continue };
        for part in value.split(',') {
            let mut parts = part.trim().split(';');
            let language = parts.next().unwrap_or_default().trim().to_ascii_lowercase();
            let quality = parts.find_map(|part| part.trim().strip_prefix("q=").map(|q| q.parse::<f32>().unwrap_or(0.0))).unwrap_or(1.0);
            if !quality.is_finite() || quality <= 0.0 || quality > 1.0 { continue; }
            let locale = if language == "en" || language.starts_with("en-") { Some(Locale::En) }
                else if language == "zh" || language.starts_with("zh-") { Some(Locale::ZhCn) } else { None };
            if let Some(locale) = locale {
                if best.map(|(q, _)| quality > q).unwrap_or(true) { best = Some((quality, locale)); }
            }
        }
    }
    best.map(|(_, locale)| locale).unwrap_or(Locale::ZhCn)
}

pub async fn public_middleware(mut request: Request, next: Next) -> Response {
    let locale = public_locale(request.headers());
    // Never let a browser supply the internal trust header.
    request.headers_mut().insert("x-open-service-locale", HeaderValue::from_static(locale.as_str()));
    scope(locale, next.run(request)).await
}

pub async fn internal_middleware(request: Request, next: Next) -> Response {
    let locale = request.headers().get("x-open-service-locale").and_then(|v| v.to_str().ok()).and_then(Locale::parse).unwrap_or_else(|| public_locale(request.headers()));
    scope(locale, next.run(request)).await
}

type Catalogue = BTreeMap<String, BTreeMap<String, String>>;
fn catalogue() -> &'static Catalogue {
    static CATALOGUE: OnceLock<Catalogue> = OnceLock::new();
    CATALOGUE.get_or_init(|| serde_json::from_str(include_str!("i18n/messages.json")).expect("checked message catalogue"))
}

pub fn code_for(original: &str) -> Option<&'static str> {
    static CODES: OnceLock<BTreeMap<&'static str, &'static str>> = OnceLock::new();
    CODES.get_or_init(|| catalogue().iter().filter_map(|(code, values)| values.get("zh-CN").map(|text| (text.as_str(), code.as_str()))).collect()).get(original).copied()
}

pub fn render(locale: Locale, code: &str, params: &Value) -> String {
    let Some(template) = catalogue().get(code).and_then(|values| values.get(locale.as_str())) else { return code.to_string() };
    let mut rendered = String::with_capacity(template.len());
    let mut remaining = template.as_str();
    while let Some(start) = remaining.find("{{") {
        rendered.push_str(&remaining[..start]);
        let variable = &remaining[start + 2..];
        let Some(end) = variable.find("}}") else { rendered.push_str(&remaining[start..]); return rendered };
        let key = &variable[..end];
        if let Some(value) = params.get(key) {
            if let Some(value) = value.as_str() { rendered.push_str(value); } else { rendered.push_str(&value.to_string()); }
        } else { rendered.push_str(&remaining[start..start + end + 4]); }
        remaining = &variable[end + 2..];
    }
    rendered.push_str(remaining);
    rendered
}

pub fn text(code: &str, params: &Value) -> String { render(current(), code, params) }

pub fn original_text(original: &str) -> String {
    code_for(original).map(|code| text(code, &json!({}))).unwrap_or_else(|| original.to_string())
}

pub fn describe(original: &str) -> (String, Value) {
    if let Some(code) = code_for(original) { return (code.to_string(), json!({})); }
    if let Some((container, action)) = original.strip_prefix("容器 ").and_then(|value| value.split_once(" 已执行 ")) {
        return ("container.controlled".to_string(), json!({"container":container,"action":action}));
    }
    for (prefix, suffix, code, parameter) in [
        ("已保存至 ", "", "download.saved", "path"),
        ("已复制到个人网盘: ", "", "drive.copy_saved", "path"),
        ("6 位验证码已发送至 ", "，10 分钟内有效", "auth.code_sent", "email"),
        ("已通过 QQ 邮箱将 6 位初始密码发送至 ", "", "auth.invite_sent", "email"),
        ("", " 已就绪", "service.ready", "service"),
        ("媒体下载排队至 ", "", "activity.download_queued", "path"),
        ("完成音频处理 ", "", "activity.audio_completed", "filename"),
        ("完成文档转换：", "", "activity.document_completed", "filename"),
        ("独占申请使用 ", "", "activity.service_claimed", "service"),
        ("释放服务 ", "", "activity.service_released", "service"),
        ("管理员执行操作: ", "", "activity.admin_action", "detail"),
        ("已开启子服务【", "】", "service.enabled", "service"),
        ("已关闭子服务【", "】并回收资源", "service.disabled_released", "service"),
        ("已强制中断 ", " 的占用并停止容器释放显存", "service.evicted", "email"),
        ("已重置【", "】占用锁并停止容器", "service.lock_reset", "service"),
        ("已主动结束 ", " 并释放显卡显存", "activity.service_ended", "service"),
        ("已锁定并挂载个人工作区 (", ")", "activity.workspace_mounted", "path"),
        ("正在放映室 #", " 观看视频", "activity.room_watching", "room"),
        ("Applio 启动失败：", "", "applio.start_failed_detail", "detail"),
    ] {
        if let Some(value) = original.strip_prefix(prefix).and_then(|value| value.strip_suffix(suffix)) {
            return (code.to_string(), json!({parameter:value}));
        }
    }
    ("activity.custom".to_string(), json!({"detail":original}))
}

pub fn localize_message_body(mut body: Value) -> Value {
    if body.get("message_code").is_none() {
        if let Some(message) = body.get("message").and_then(Value::as_str) {
            let (code, params) = describe(message);
            body = with_message(body, &code, params);
        }
    }
    if let Some(notice) = body.get("notice").and_then(Value::as_str) {
        if let Some(code) = code_for(notice) {
            body["notice"] = Value::String(text(code, &json!({})));
            body["notice_code"] = Value::String(code.into());
            body["notice_params"] = json!({});
        }
    }
    body
}

fn fallback_code(status: StatusCode) -> &'static str {
    match status.as_u16() {
        400 | 422 => "request.invalid", 401 => "auth.required", 403 => "request.forbidden",
        404 => "request.not_found", 409 => "request.conflict", 413 => "request.too_large",
        429 => "request.busy", 502 | 503 | 504 => "service.unavailable", _ => "request.failed",
    }
}

pub fn error_value(status: StatusCode, original: String) -> Value {
    if let Some(code) = code_for(&original) {
        json!({"error":text(code, &json!({})), "code":code, "params":{}})
    } else if let Some(code) = [
        ("读取网盘视频流失败:", "room.stream_failed"), ("创建好友账号失败:", "auth.account_create_failed"),
        ("连接网盘子服务 (open-service-drive) 失败:", "drive.connection_failed"),
        ("无法发布模型：", "model.publish_failed"), ("无法调用 Applio 模型下载器：", "model.downloader_failed"),
        ("清理暂存文件失败:", "storage.cleanup_failed"), ("发布文件失败（", "storage.publish_failed"),
        ("读取目录失败:", "drive.read_failed"), ("删除目录失败:", "drive.delete_folder_failed"),
        ("删除文件失败:", "drive.delete_file_failed"), ("保存上传会话失败:", "upload.session_save_failed"),
        ("创建分片失败:", "upload.chunk_create_failed"), ("读取网络流中断:", "upload.stream_interrupted"),
        ("写入分片失败:", "upload.chunk_write_failed"), ("创建目标文件失败:", "drive.create_failed"),
        ("重命名失败:", "drive.rename_failed"), ("复制文件失败:", "drive.copy_failed"),
        ("计算文件校验值失败:", "drive.hash_failed"), ("创建分享链接失败:", "share.create_failed"),
    ].into_iter().find_map(|(prefix, code)| original.starts_with(prefix).then_some(code)) {
        json!({"error":text(code, &json!({})), "code":code, "params":{}, "detail":original})
    } else {
        let code = fallback_code(status);
        json!({"error":text(code, &json!({})), "code":code, "params":{}, "detail":original})
    }
}

fn json_error(status: StatusCode, body: Value) -> Response {
    let mut response = (status, Json(body)).into_response();
    response.headers_mut().insert(header::CONTENT_LANGUAGE, HeaderValue::from_static(current().as_str()));
    response.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

pub fn error(status: StatusCode, original: impl Into<String>) -> Response { json_error(status, error_value(status, original.into())) }

pub fn error_code(status: StatusCode, code: &str, params: Value) -> Response {
    json_error(status, json!({"error":text(code, &params), "code":code, "params":params}))
}

pub fn upstream_error(status: StatusCode, mut body: Value) -> Response {
    if let Some(code) = body.get("code").and_then(Value::as_str).filter(|code| !code.is_empty()) {
        if catalogue().contains_key(code) {
            let message = text(code, body.get("params").unwrap_or(&Value::Null));
            body["error"] = Value::String(message);
        }
        if body.get("params").is_none() { body["params"] = json!({}); }
        json_error(status, body)
    } else {
        error(status, body.get("error").and_then(Value::as_str).unwrap_or("无法将任务产物存入网盘"))
    }
}

pub fn with_message(mut body: Value, code: &str, params: Value) -> Value {
    body["message"] = Value::String(text(code, &params));
    body["message_code"] = Value::String(code.to_string());
    body["message_params"] = params;
    body
}

#[cfg(test)]
mod tests {
    use super::*;
    use tower::ServiceExt;

    #[tokio::test]
    async fn inaccessible_conversion_and_technical_details_keep_canonical_summaries() {
        for locale in [Locale::ZhCn, Locale::En] {
            scope(locale, async {
                let response = error(StatusCode::from_u16(404).unwrap_or(StatusCode::BAD_GATEWAY), "转换结果不存在或不属于当前账号");
                assert_eq!(response.status(), StatusCode::NOT_FOUND);
                let body: Value = serde_json::from_slice(&axum::body::to_bytes(response.into_body(), 65536).await.unwrap()).unwrap();
                assert_eq!(body["code"], "conversion.result_inaccessible");
                assert_eq!(body["params"], json!({}));
                assert_eq!(body["error"], render(locale, "conversion.result_inaccessible", &body["params"]));
                assert!(body.get("detail").is_none());
                for original in ["engine detail 17", "无法发布模型：engine detail 17"] {
                    let body = error_value(StatusCode::INTERNAL_SERVER_ERROR, original.to_string());
                    assert_eq!(body["error"], render(locale, body["code"].as_str().unwrap(), &body["params"]));
                    assert_eq!(body["detail"], original);
                }
            }).await;
        }
    }

    #[tokio::test]
    async fn middleware_returns_localized_errors_and_replaces_spoofed_headers() {
        async fn handler(headers: HeaderMap) -> Response {
            assert_eq!(headers["x-open-service-locale"], current().as_str());
            tokio::task::yield_now().await;
            error(StatusCode::FORBIDDEN, "个人网盘空间不足（包含未完成上传的预留空间）")
        }
        let router = axum::Router::new().route("/", axum::routing::get(handler)).layer(axum::middleware::from_fn(public_middleware));
        for (cookie, language, expected_locale, expected_text) in [
            ("os_locale=en", "zh-CN", "en", "Your drive is full"),
            ("os_locale=zh-CN", "en", "zh-CN", "个人网盘空间不足"),
            ("os_locale=invalid", "en-US,en;q=0.8", "en", "Your drive is full"),
            ("", "fr", "zh-CN", "个人网盘空间不足"),
        ] {
            let response = router.clone().oneshot(Request::builder().uri("/")
                .header(header::COOKIE, cookie).header(header::ACCEPT_LANGUAGE, language)
                .header("x-open-service-locale", "en").body(axum::body::Body::empty()).unwrap()).await.unwrap();
            assert_eq!(response.status(), StatusCode::FORBIDDEN);
            assert_eq!(response.headers()[header::CONTENT_LANGUAGE], expected_locale);
            let body: Value = serde_json::from_slice(&axum::body::to_bytes(response.into_body(), 65536).await.unwrap()).unwrap();
            assert_eq!(body["code"], "drive.quota_exceeded");
            assert_eq!(body["params"], json!({}));
            assert!(body["error"].as_str().unwrap().starts_with(expected_text));
        }
    }

    #[tokio::test]
    async fn upstream_error_keeps_codes_parameters_and_business_fields() {
        scope(Locale::En, async {
            let response = upstream_error(StatusCode::BAD_REQUEST, json!({"error":"旧文案","code":"upload.chunk_missing","params":{"index":3},"upload_id":"keep-me"}));
            assert_eq!(response.status(), StatusCode::BAD_REQUEST);
            let body: Value = serde_json::from_slice(&axum::body::to_bytes(response.into_body(),65536).await.unwrap()).unwrap();
            assert_eq!(body["code"], "upload.chunk_missing");
            assert_eq!(body["params"]["index"], 3);
            assert_eq!(body["upload_id"], "keep-me");
            assert!(body["error"].as_str().unwrap().starts_with("Chunk #3"));
            let raw = error_value(StatusCode::INTERNAL_SERVER_ERROR, "engine failure 17".into());
            assert_eq!(raw["detail"], "engine failure 17");
            assert_eq!(raw["code"], "request.failed");
        }).await;
    }
    #[test]
    fn public_precedence_rejects_internal_override() {
        let mut headers = HeaderMap::new();
        headers.insert("x-open-service-locale", HeaderValue::from_static("en"));
        assert_eq!(public_locale(&headers), Locale::ZhCn);
        headers.insert(header::ACCEPT_LANGUAGE, HeaderValue::from_static("fr;q=1,en-US;q=0.7,zh;q=0.3"));
        assert_eq!(public_locale(&headers), Locale::En);
        headers.insert(header::COOKIE, HeaderValue::from_static("os_session=unchanged; os_locale=zh-CN"));
        assert_eq!(public_locale(&headers), Locale::ZhCn);
        headers.insert(header::COOKIE, HeaderValue::from_static("os_locale=invalid"));
        headers.insert(header::ACCEPT_LANGUAGE, HeaderValue::from_static("en;q=0,zh-CN;q=0.5"));
        assert_eq!(public_locale(&headers), Locale::ZhCn);
    }
    #[tokio::test]
    async fn concurrent_requests_and_nested_scopes_are_isolated() {
        let zh = scope(Locale::ZhCn, async { tokio::task::yield_now().await; assert_eq!(current(), Locale::ZhCn); });
        let en = scope(Locale::En, async { tokio::task::yield_now().await; assert_eq!(current(), Locale::En); scope(Locale::ZhCn, async { assert_eq!(current(), Locale::ZhCn); }).await; assert_eq!(current(), Locale::En); });
        tokio::join!(zh, en);
        assert_eq!(current(), Locale::ZhCn);
    }
    #[test]
    fn catalogues_and_parameters_match_and_values_are_not_reexpanded() {
        for (code, translations) in catalogue() {
            assert_eq!(translations.len(), 2, "{code}");
            let placeholders = |value: &str| -> std::collections::BTreeSet<String> { value.split("{{").skip(1).map(|part| part.split("}}").next().unwrap().to_string()).collect() };
            assert_eq!(placeholders(&translations["zh-CN"]), placeholders(&translations["en"]), "{code}");
        }
        assert!(render(Locale::En, "download.saved", &json!({"path":"{{email}}"})).contains("{{email}}"));
        let (code, params) = describe("已保存至 downloads/a {{email}}.wav");
        assert_eq!(code, "download.saved");
        assert_eq!(params, json!({"path":"downloads/a {{email}}.wav"}));
        assert_eq!(render(Locale::En, &code, &params), "Saved to downloads/a {{email}}.wav");
    }
}
