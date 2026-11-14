use lettre::{
    message::{header::ContentType, Mailbox, MultiPart, SinglePart},
    transport::smtp::authentication::Credentials,
    AsyncSmtpTransport, AsyncTransport, Message, Tokio1Executor,
};
use tracing::{info, warn};
use crate::i18n::{self, Locale};

const INVITE_TEMPLATE: &str = include_str!("../templates/invite.html");
const VERIFICATION_TEMPLATE: &str = include_str!("../templates/verification.html");
const INVITE_TEMPLATE_EN: &str = include_str!("../templates/invite.en.html");
const VERIFICATION_TEMPLATE_EN: &str = include_str!("../templates/verification.en.html");

fn escape_html(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len());
    for character in value.chars() {
        match character {
            '&' => escaped.push_str("&amp;"),
            '<' => escaped.push_str("&lt;"),
            '>' => escaped.push_str("&gt;"),
            '"' => escaped.push_str("&quot;"),
            '\'' => escaped.push_str("&#39;"),
            _ => escaped.push(character),
        }
    }
    escaped
}

fn render_template(template: &str, fields: &[(&str, &str)]) -> Result<String, String> {
    let mut rendered = String::with_capacity(template.len());
    let mut remaining = template;
    while let Some(start) = remaining.find("{{") {
        rendered.push_str(&remaining[..start]);
        let variable = &remaining[start + 2..];
        let end = variable.find("}}").ok_or("邮件模板变量未闭合")?;
        let key = &variable[..end];
        let value = fields
            .iter()
            .find(|(name, _)| *name == key)
            .map(|(_, value)| *value)
            .ok_or("邮件模板包含未定义变量")?;
        // Insert values once so placeholder-shaped user text is never expanded.
        rendered.push_str(&escape_html(value));
        remaining = &variable[end + 2..];
    }
    rendered.push_str(remaining);
    Ok(rendered)
}

fn checked_portal_url(value: &str) -> Result<String, String> {
    let url = reqwest::Url::parse(value.trim()).map_err(|_| "邮件门户地址无效")?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err("邮件门户地址必须使用 HTTP 或 HTTPS".into());
    }
    Ok(url.to_string())
}

pub fn render_invite_html(
    recipient_email: &str,
    password: &str,
    quota_gb: i64,
    portal_url: &str,
) -> Result<String, String> {
    render_invite_html_for(i18n::current(), recipient_email, password, quota_gb, portal_url)
}

pub fn render_invite_html_for(
    locale: Locale, recipient_email: &str, password: &str, quota_gb: i64, portal_url: &str,
) -> Result<String, String> {
    let quota = quota_gb.to_string();
    let portal = checked_portal_url(portal_url)?;
    render_template(
        if locale == Locale::En { INVITE_TEMPLATE_EN } else { INVITE_TEMPLATE },
        &[
            ("recipient_email", recipient_email),
            ("password", password),
            ("quota_gb", &quota),
            ("portal_url", &portal),
        ],
    )
}

fn verification_action(locale: Locale, purpose: &str) -> &'static str {
    match (locale, purpose == "change_password") {
        (Locale::En, true) => "change your password", (Locale::En, false) => "reset your password",
        (Locale::ZhCn, true) => "修改登录密码", (Locale::ZhCn, false) => "重置登录密码",
    }
}

pub fn render_verification_html(
    recipient_email: &str,
    code: &str,
    purpose: &str,
    portal_url: &str,
) -> Result<String, String> {
    render_verification_html_for(i18n::current(), recipient_email, code, purpose, portal_url)
}

pub fn render_verification_html_for(
    locale: Locale, recipient_email: &str, code: &str, purpose: &str, portal_url: &str,
) -> Result<String, String> {
    let portal = checked_portal_url(portal_url)?;
    render_template(
        if locale == Locale::En { VERIFICATION_TEMPLATE_EN } else { VERIFICATION_TEMPLATE },
        &[
            ("recipient_email", recipient_email),
            ("code", code),
            ("action_label", verification_action(locale, purpose)),
            ("portal_url", &portal),
        ],
    )
}

pub struct EmailPreview {
    pub subject: String,
    pub plain_text: String,
    pub html: String,
}

pub fn preview_invite(locale: Locale, recipient: &str, password: &str, quota: i64, portal: &str) -> Result<EmailPreview, String> {
    Ok(EmailPreview {
        subject: if locale == Locale::En { "[Open-Service] Your account is ready" } else { "【Open-Service】账号已开通" }.into(),
        plain_text: if locale == Locale::En {
            format!("Your Open-Service account is ready.\nEmail: {recipient}\nInitial password: {password}\nDrive space: {quota} GB\nSign in: {portal}\nYou can change your password after signing in.")
        } else {
            format!("你的 Open-Service 账号已开通。\n登录邮箱：{recipient}\n初始密码：{password}\n网盘容量：{quota} GB\n登录地址：{portal}\n登录后可以在账号设置中修改密码。")
        },
        html: render_invite_html_for(locale, recipient, password, quota, portal)?,
    })
}

pub fn preview_verification(locale: Locale, recipient: &str, code: &str, purpose: &str, portal: &str) -> Result<EmailPreview, String> {
    let action = verification_action(locale, purpose);
    Ok(EmailPreview {
        subject: if locale == Locale::En { format!("[Open-Service] Verification code to {action}: {code}") } else { format!("【Open-Service】{action}验证码：{code}") },
        plain_text: if locale == Locale::En {
            format!("Use this 6-character code to {action}: {code}\nIt expires in 10 minutes. If you didn't request this, ignore this email.")
        } else { format!("你正在进行【{action}】操作，6 位验证码为：{code}（10 分钟内有效）。") },
        html: render_verification_html_for(locale, recipient, code, purpose, portal)?,
    })
}

#[derive(Clone, Debug)]
pub struct SmtpConfig {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth_code: String,
    pub from_name: String,
    pub public_base_url: String,
}

impl SmtpConfig {
    pub fn from_env() -> Self {
        Self {
            host: std::env::var("SMTP_HOST").unwrap_or_else(|_| "smtp.qq.com".to_string()),
            port: std::env::var("SMTP_PORT")
                .ok()
                .and_then(|s| s.parse::<u16>().ok())
                .unwrap_or(465),
            username: std::env::var("SMTP_USERNAME").unwrap_or_default(),
            auth_code: std::env::var("SMTP_AUTH_CODE").unwrap_or_default(),
            from_name: std::env::var("SMTP_FROM_NAME")
                .unwrap_or_else(|_| "Open-Service 服务中心".to_string()),
            public_base_url: std::env::var("PUBLIC_BASE_URL")
                .unwrap_or_else(|_| "http://localhost:21021".to_string()),
        }
    }

    pub fn is_configured(&self) -> bool {
        !self.username.is_empty()
            && !self.auth_code.is_empty()
            && !self.username.contains("your_qq_email")
            && !self.auth_code.contains("your_16_char")
    }

    pub async fn send_invite_email(
        &self,
        recipient_email: &str,
        initial_password_6char: &str,
        quota_gb: i64,
    ) -> Result<(), String> {
        let preview = preview_invite(i18n::current(), recipient_email, initial_password_6char, quota_gb, &self.public_base_url)?;
        self.send_raw_email(recipient_email, &preview.subject, preview.plain_text, preview.html)
            .await
    }

    pub async fn send_verification_code_email(
        &self,
        recipient_email: &str,
        code_6char: &str,
        purpose: &str,
    ) -> Result<(), String> {
        let preview = preview_verification(i18n::current(), recipient_email, code_6char, purpose, &self.public_base_url)?;
        self.send_raw_email(recipient_email, &preview.subject, preview.plain_text, preview.html)
            .await
    }

    async fn send_raw_email(
        &self,
        recipient_email: &str,
        subject: &str,
        plain_body: String,
        html_body: String,
    ) -> Result<(), String> {
        if !self.is_configured() {
            warn!("SMTP 尚未配置真实 QQ 邮箱授权码，跳过实际网络发信");
            return Err(
                "未配置有效的 QQ 邮箱 SMTP 凭据（请在 .env 中配置 SMTP_USERNAME 与 16 位 SMTP_AUTH_CODE）"
                    .to_string(),
            );
        }

        let from_addr = format!("{} <{}>", self.from_name, self.username)
            .parse::<Mailbox>()
            .or_else(|_| self.username.parse::<Mailbox>())
            .map_err(|e| format!("发件人邮箱格式错误: {e}"))?;

        let to_addr = recipient_email
            .parse::<Mailbox>()
            .map_err(|e| format!("收件人邮箱格式错误: {e}"))?;

        let email = Message::builder()
            .from(from_addr)
            .to(to_addr)
            .subject(subject)
            .multipart(
                MultiPart::alternative()
                    .singlepart(
                        SinglePart::builder()
                            .header(ContentType::TEXT_PLAIN)
                            .body(plain_body),
                    )
                    .singlepart(
                        SinglePart::builder()
                            .header(ContentType::TEXT_HTML)
                            .body(html_body),
                    ),
            )
            .map_err(|e| format!("构建邮件失败: {e}"))?;

        let creds = Credentials::new(self.username.clone(), self.auth_code.clone());

        let mailer = if self.port == 465 {
            AsyncSmtpTransport::<Tokio1Executor>::relay(&self.host)
                .map_err(|e| format!("连接 SMTP 失败: {e}"))?
                .port(self.port)
                .credentials(creds)
                .build()
        } else {
            AsyncSmtpTransport::<Tokio1Executor>::starttls_relay(&self.host)
                .map_err(|e| format!("连接 STARTTLS SMTP 失败: {e}"))?
                .port(self.port)
                .credentials(creds)
                .build()
        };

        mailer
            .send(email)
            .await
            .map_err(|e| format!("QQ 邮箱 SMTP 发送失败: {e}"))?;

        info!("成功通过 QQ 邮箱发送邮件至 {}", recipient_email);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn english_previews_cover_subject_plain_text_html_and_escape_dynamic_values() {
        let invite = preview_invite(Locale::En, "<friend&\"'>", "A{{portal_url}}", 50, "https://example.invalid/?a=1&b=2").unwrap();
        assert_eq!(invite.subject, "[Open-Service] Your account is ready");
        assert!(invite.plain_text.contains("Drive space: 50 GB"));
        assert!(invite.html.contains("lang=\"en\""));
        assert!(invite.html.contains("&lt;friend&amp;&quot;&#39;&gt;"));
        assert!(invite.html.contains("A{{portal_url}}"));
        assert!(!invite.html.contains("账号"));
        for purpose in ["change_password", "reset_password"] {
            let preview = preview_verification(Locale::En, "friend@example.invalid", "<A&B>", purpose, "https://example.invalid/").unwrap();
            assert!(preview.subject.contains("Verification code"));
            assert!(preview.plain_text.contains("10 minutes"));
            assert!(preview.html.contains("&lt;A&amp;B&gt;"));
            assert!(!preview.html.contains("{{"));
        }
    }

    #[test]
    fn invitation_renders_every_field_and_a_valid_portal_link() {
        let html = render_invite_html(
            "friend@example.invalid",
            "R7K9M2",
            50,
            "https://example.invalid/",
        )
        .unwrap();
        for value in [
            "friend@example.invalid",
            "R7K9M2",
            "50 GB 个人网盘",
            "href=\"https://example.invalid/\"",
        ] {
            assert!(html.contains(value), "missing {value}");
        }
        assert!(!html.contains("{{"));
    }

    #[test]
    fn dynamic_fields_are_escaped_and_not_reexpanded() {
        let html = render_invite_html(
            "<friend&\"'>",
            "A{{portal_url}}",
            37,
            "https://example.invalid/?one=1&two=2",
        )
        .unwrap();
        assert!(html.contains("&lt;friend&amp;&quot;&#39;&gt;"));
        assert!(html.contains("A{{portal_url}}"));
        assert!(html.contains("href=\"https://example.invalid/?one=1&amp;two=2\""));
        assert!(!html.contains("<friend"));
    }

    #[test]
    fn verification_uses_the_same_design_and_escapes_the_code() {
        let html = render_verification_html(
            "friend@example.invalid",
            "<A&B>",
            "change_password",
            "https://example.invalid/",
        )
        .unwrap();
        assert!(html.contains("&lt;A&amp;B&gt;"));
        assert!(html.contains("修改登录密码"));
        assert!(html.contains("10 分钟"));
        assert!(!html.contains("{{"));
        let reset = render_verification_html(
            "friend@example.invalid",
            "K8P4N6",
            "reset_password",
            "https://example.invalid/",
        )
        .unwrap();
        assert!(reset.contains("重置登录密码"));
    }

    #[test]
    fn portal_links_cannot_use_script_or_local_file_schemes() {
        for url in [
            "javascript:alert(1)",
            "file:///F:/private",
            "data:text/html,test",
            "/relative",
        ] {
            assert!(render_invite_html("friend@example.invalid", "R7K9M2", 50, url).is_err());
            assert!(render_verification_html(
                "friend@example.invalid",
                "K8P4N6",
                "reset_password",
                url
            )
            .is_err());
        }
    }

    #[test]
    fn template_errors_do_not_leave_unresolved_variables() {
        assert!(render_template("{{missing}}", &[]).is_err());
        assert!(render_template(
            "{{recipient_email",
            &[("recipient_email", "friend@example.invalid")]
        )
        .is_err());
    }
}
