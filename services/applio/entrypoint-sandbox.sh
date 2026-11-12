#!/usr/bin/env sh
set -e

STORAGE_ROOT="/app/storage"
ACTIVE_USER_FILE="${STORAGE_ROOT}/active_applio_user.txt"

if [ -f "${ACTIVE_USER_FILE}" ]; then
    RAW_USER=$(cat "${ACTIVE_USER_FILE}" | tr -d '\r\n ')
else
    RAW_USER=""
fi

# 安全过滤：仅允许字母、数字、下划线、横杠、点号，防止路径穿越
SAFE_USER=$(printf "%s" "${RAW_USER}" | sed 's/[^a-zA-Z0-9._-]//g')
if [ -z "${SAFE_USER}" ]; then
    SAFE_USER="admin_default"
fi

USER_APPLIO_ROOT="${STORAGE_ROOT}/users/${SAFE_USER}/applio"
PUBLIC_PRETRAINED="${STORAGE_ROOT}/public/applio_pretrained"
PUBLIC_UVR5_MODELS="${STORAGE_ROOT}/public/uvr5_models"
PUBLIC_APPLIO_PLUGINS="${STORAGE_ROOT}/public/applio_plugins"

echo "[open-service-applio] 正在为用户目录 [${SAFE_USER}] 挂载物理隔离沙盒与 UVR5 插件..."

# 1. 确保当前独占用户的网盘子目录与公共 UVR5/插件池全部存在
mkdir -p "${USER_APPLIO_ROOT}/models"
mkdir -p "${USER_APPLIO_ROOT}/audios"
mkdir -p "${USER_APPLIO_ROOT}/audios/uvr_vocals"
mkdir -p "${USER_APPLIO_ROOT}/audios/uvr_instrumentals"
mkdir -p "${USER_APPLIO_ROOT}/outputs"
mkdir -p "${USER_APPLIO_ROOT}/datasets"
mkdir -p "${PUBLIC_PRETRAINED}"
mkdir -p "${PUBLIC_UVR5_MODELS}"
mkdir -p "${PUBLIC_APPLIO_PLUGINS}"

# 2. 将 Applio 内部写死的单人目录全部重定向（软链接）到当前用户的个人网盘目录
rm -rf /app/logs /app/assets/audios /app/audios /app/outputs /app/datasets
mkdir -p /app/assets

ln -sfn "${USER_APPLIO_ROOT}/models" /app/logs
ln -sfn "${USER_APPLIO_ROOT}/audios" /app/assets/audios
ln -sfn "${USER_APPLIO_ROOT}/audios" /app/audios
ln -sfn "${USER_APPLIO_ROOT}/outputs" /app/outputs
ln -sfn "${USER_APPLIO_ROOT}/datasets" /app/datasets

# 3. 集成 UVR5 (人声伴奏分离插件) 与公共权重模型池
#    让 Applio 内置插件/UVR 直接共享读取 storage/public/uvr5_models，并将分离出的干音/伴奏直接落入用户的 applio/audios
mkdir -p /app/rvc/models /app/tabs/plugins/installed
ln -sfn "${PUBLIC_UVR5_MODELS}" /app/rvc/models/uvr5
ln -sfn "${USER_APPLIO_ROOT}/audios/uvr_vocals" /app/uvr_vocals_out
ln -sfn "${USER_APPLIO_ROOT}/audios/uvr_instrumentals" /app/uvr_instrumentals_out

# 自动挂载公共插件目录中的 Applio 插件（如 UVR5 / Audio-Separator 插件包）
for plugin_dir in "${PUBLIC_APPLIO_PLUGINS}"/*; do
    if [ -d "${plugin_dir}" ]; then
        plugin_name=$(basename "${plugin_dir}")
        ln -sfn "${plugin_dir}" "/app/tabs/plugins/installed/${plugin_name}"
        echo "[open-service-applio] 已加载内置插件: ${plugin_name}"
    fi
done

echo "[open-service-applio] 隔离挂载与 UVR5 插件关联完成："
echo "  - 个人模型目录 -> ${USER_APPLIO_ROOT}/models"
echo "  - 个人干音目录 (含 UVR 分离输出) -> ${USER_APPLIO_ROOT}/audios"
echo "  - 个人成品目录 -> ${USER_APPLIO_ROOT}/outputs"
echo "  - 公共 UVR5 模型池 -> ${PUBLIC_UVR5_MODELS}"

# 4. 启动 Applio WebUI
exec python app.py --port 7860 --listen
