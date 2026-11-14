// Portal mode deliberately has no standalone accounts or anonymous users.
export const ACCOUNT_REGISTRATION = false;
export const HTTP_ALLOWED = true;
export const ALLOW_UNAUTHENTICATED = false;
export const AUTO_DELETE_EVERY_N_HOURS = 0;
export const HIDE_HISTORY = false;
export const BRANDING = "格式转换";
export const WEBROOT = (process.env.WEBROOT ?? "/toolbox/convert").replace(/\/$/, "");
export const LANGUAGE = "zh-CN";
export const MAX_CONVERT_PROCESS = 2;
export const UNAUTHENTICATED_USER_SHARING = false;
export const TIMEZONE = process.env.TZ || "Asia/Shanghai";
