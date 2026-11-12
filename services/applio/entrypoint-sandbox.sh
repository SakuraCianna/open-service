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

echo "[open-service-applio] 正在为用户目录 [${SAFE_USER}] 挂载物理隔离沙盒..."

# 1. 确保当前独占用户的网盘子目录全部存在
mkdir -p "${USER_APPLIO_ROOT}/models"
mkdir -p "${USER_APPLIO_ROOT}/audios"
mkdir -p "${USER_APPLIO_ROOT}/outputs"
mkdir -p "${USER_APPLIO_ROOT}/datasets"
mkdir -p "${PUBLIC_PRETRAINED}"

# 2. 将 Applio 内部写死的单人目录全部重定向（软链接）到当前用户的个人网盘目录
#    - /app/logs          -> 用户个人的模型与训练日志 (models)
#    - /app/assets/audios -> 用户个人的输入干音 (audios)
#    - /app/audios        -> 用户个人的输入干音兼容路径 (audios)
#    - /app/outputs       -> 用户个人的推理导出成品 (outputs)
#    - /app/datasets      -> 用户个人的训练数据集 (datasets)
rm -rf /app/logs /app/assets/audios /app/audios /app/outputs /app/datasets
mkdir -p /app/assets

ln -sfn "${USER_APPLIO_ROOT}/models" /app/logs
ln -sfn "${USER_APPLIO_ROOT}/audios" /app/assets/audios
ln -sfn "${USER_APPLIO_ROOT}/audios" /app/audios
ln -sfn "${USER_APPLIO_ROOT}/outputs" /app/outputs
ln -sfn "${USER_APPLIO_ROOT}/datasets" /app/datasets

echo "[open-service-applio] 隔离挂载完成："
echo "  - 个人模型目录 -> ${USER_APPLIO_ROOT}/models"
echo "  - 个人干音目录 -> ${USER_APPLIO_ROOT}/audios"
echo "  - 个人成品目录 -> ${USER_APPLIO_ROOT}/outputs"

# 3. 启动 Applio WebUI
exec python app.py --port 7860 --listen
