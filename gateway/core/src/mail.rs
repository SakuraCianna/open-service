use lettre::{
    message::{header::ContentType, Mailbox, MultiPart, SinglePart},
    transport::smtp::authentication::Credentials,
    AsyncSmtpTransport, AsyncTransport, Message, Tokio1Executor,
};
use tracing::{info, warn};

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
                .unwrap_or_else(|_| "http://localhost:8080".to_string()),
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
        let subject = "【Open-Service】你的专属账号与网盘空间已开通";
        let html_body = format!(
            r#"<!DOCTYPE html>
<html>
<body style="font-family: 'Google Sans', Roboto, -apple-system, BlinkMacSystemFont, sans-serif; background-color: #f8fafd; padding: 32px; color: #1f1f1f;">
  <div style="max-width: 520px; margin: 0 auto; background: #ffffff; border-radius: 24px; padding: 32px; border: 1px solid #e1e3e1;">
    <div style="font-size: 22px; font-weight: 600; color: #0b57d0; margin-bottom: 16px;">Open-Service 个人云与 AI 服务中心</div>
    <p style="font-size: 15px; line-height: 1.6; color: #444746;">你好！管理员已为你开通了专属访问账号，并分配了 <strong>{quota_gb} GB</strong> 的独立物理隔离网盘空间。</p>
    <div style="background: #f0f4f9; border-radius: 16px; padding: 20px; margin: 24px 0;">
      <div style="font-size: 13px; color: #444746; margin-bottom: 6px;">登录邮箱（唯一账号）</div>
      <div style="font-size: 16px; font-weight: 600; color: #1f1f1f; margin-bottom: 16px;">{recipient_email}</div>
      <div style="font-size: 13px; color: #444746; margin-bottom: 6px;">初始 6 位密码</div>
      <div style="font-family: monospace; font-size: 24px; font-weight: 700; letter-spacing: 4px; color: #0b57d0;">{initial_password_6char}</div>
    </div>
    <p style="font-size: 14px; color: #444746; line-height: 1.6;">
      点击下方按钮即可访问门户（首次登录后可通过邮箱验证码自行修改密码）：
    </p>
    <div style="margin-top: 24px;">
      <a href="{base_url}" style="display: inline-block; background: #0b57d0; color: #ffffff; text-decoration: none; padding: 12px 28px; border-radius: 999px; font-weight: 500; font-size: 14px;">进入 Open-Service 门户</a>
    </div>
  </div>
</body>
</html>"#,
            quota_gb = quota_gb,
            recipient_email = recipient_email,
            initial_password_6char = initial_password_6char,
            base_url = self.public_base_url
        );

        let plain_body = format!(
            "你好！你的 Open-Service 专属账号已开通。\n登录邮箱: {}\n初始6位密码: {}\n分配网盘空间: {} GB\n访问地址: {}",
            recipient_email, initial_password_6char, quota_gb, self.public_base_url
        );

        self.send_raw_email(recipient_email, subject, plain_body, html_body)
            .await
    }

    pub async fn send_verification_code_email(
        &self,
        recipient_email: &str,
        code_6char: &str,
        purpose: &str,
    ) -> Result<(), String> {
        let action_label = if purpose == "change_password" {
            "修改登录密码"
        } else {
            "找回 / 重置登录密码"
        };
        let subject = format!("【Open-Service】{}验证码：{}", action_label, code_6char);
        let html_body = format!(
            r#"<!DOCTYPE html>
<html>
<body style="font-family: 'Google Sans', Roboto, -apple-system, BlinkMacSystemFont, sans-serif; background-color: #f8fafd; padding: 32px; color: #1f1f1f;">
  <div style="max-width: 520px; margin: 0 auto; background: #ffffff; border-radius: 24px; padding: 32px; border: 1px solid #e1e3e1;">
    <div style="font-size: 20px; font-weight: 600; color: #0b57d0; margin-bottom: 16px;">Open-Service 安全验证</div>
    <p style="font-size: 15px; line-height: 1.6; color: #444746;">你正在对账号 <strong>{recipient_email}</strong> 进行 <strong>{action_label}</strong> 操作，请在 10 分钟内输入以下 6 位验证码：</p>
    <div style="background: #f0f4f9; border-radius: 16px; padding: 24px; margin: 24px 0; text-align: center;">
      <div style="font-family: monospace; font-size: 32px; font-weight: 700; letter-spacing: 6px; color: #0b57d0;">{code_6char}</div>
    </div>
    <p style="font-size: 13px; color: #747775;">如非本人操作，请忽略本邮件。</p>
  </div>
</body>
</html>"#,
            recipient_email = recipient_email,
            action_label = action_label,
            code_6char = code_6char
        );

        let plain_body = format!(
            "你正在进行【{}】操作，6 位验证码为：{}（10 分钟内有效）。",
            action_label, code_6char
        );

        self.send_raw_email(recipient_email, &subject, plain_body, html_body)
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
            warn!(
                "SMTP 尚未配置真实 QQ 邮箱授权码，跳过实际网络发信 -> 收件人: {}, 主题: {}",
                recipient_email, subject
            );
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

        let mailer = AsyncSmtpTransport::<Tokio1Executor>::Wrapper::new(
            if self.port == 465 {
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
            },
        );

        mailer
            .0
            .send(email)
            .await
            .map_err(|e| format!("QQ 邮箱 SMTP 发送失败: {e}"))?;

        info!("成功通过 QQ 邮箱发送邮件至 {}", recipient_email);
        Ok(())
    }
}

struct Wrapper<T>(T);
impl<T> Wrapper<T> {
    fn new(inner: T) -> Self {
        Self(inner)
    }
}
