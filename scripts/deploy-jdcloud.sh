#!/usr/bin/env bash
# Deploy kotonoha-japanese-learning to JD Cloud (rsync + npm + pm2 + nginx).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
REMOTE="${DEPLOY_HOST:-ubuntu@111.228.6.222}"
REMOTE_DIR="${DEPLOY_PATH:-/opt/kotonoha-japanese-learning}"
STAGING="/tmp/kotonoha-japanese-learning-deploy"
PORT="${DEPLOY_PORT:-8791}"
DOMAIN="${DEPLOY_DOMAIN:-japan.aidigitcloud.cn}"

echo "==> Build locally"
cd "${ROOT}"
npm run build

echo "==> Stage to ${REMOTE}:${STAGING}"
ssh "${REMOTE}" "rm -rf '${STAGING}' && mkdir -p '${STAGING}'"
rsync -az \
  --exclude '.git' \
  --exclude 'tmp-e2e-shots' \
  --exclude 'node_modules' \
  --exclude '.env*' \
  --exclude '.postgres-data' \
  --exclude '.DS_Store' \
  --exclude 'dist' \
  --exclude 'data' \
  --exclude 'artifacts' \
  "${ROOT}/" "${REMOTE}:${STAGING}/"
rsync -az "${ROOT}/dist/" "${REMOTE}:${STAGING}/dist/"


echo "==> Install into ${REMOTE_DIR}, DB, nginx, pm2"
ssh "${REMOTE}" bash -s <<REMOTE
set -euo pipefail
STAGING='${STAGING}'
REMOTE_DIR='${REMOTE_DIR}'
PORT='${PORT}'
DOMAIN='${DOMAIN}'

sudo mkdir -p "\${REMOTE_DIR}" "\${REMOTE_DIR}/data/tts"
sudo rsync -a \
  --exclude '.env*' \
  --exclude 'tmp-e2e-shots' \
  --exclude 'node_modules' \
  --exclude 'data' \
  "\${STAGING}/" "\${REMOTE_DIR}/"

cd "\${REMOTE_DIR}"


sudo test -f .env || { echo "Configure .env on the host before the first deployment"; exit 1; }
set_env() {
  local key="\$1"
  local value="\$2"
  if sudo grep -q "^\${key}=" "\${REMOTE_DIR}/.env"; then
    sudo sed -i "s|^\${key}=.*|\${key}=\${value}|" "\${REMOTE_DIR}/.env"
  else
    echo "\${key}=\${value}" | sudo tee -a "\${REMOTE_DIR}/.env" >/dev/null
  fi
}

set_env PORT "\${PORT}"
set_env HOST 127.0.0.1
set_env NODE_ENV production
set_env LLM_GATEWAY_URL https://aiapimgrapi.aidigitcloud.cn
set_env LLM_GATEWAY_TENANT Japan
set_env LLM_GATEWAY_CHAT_CAPABILITY quality-chat
set_env LLM_GATEWAY_ENRICH_CAPABILITY fast-chat
set_env LLM_GATEWAY_PASSAGE_CAPABILITY fast-chat
set_env LLM_GATEWAY_SPEECH_CAPABILITY speech
set_env LLM_GATEWAY_VISION_CAPABILITY vision

sudo python3 scripts/secure-db.py
sudo chown -R ubuntu:ubuntu "\${REMOTE_DIR}"
cd "\${REMOTE_DIR}"
npm install --omit=dev

NGINX_SNIPPET=/etc/nginx/conf.d/kotonoha-japanese-learning.conf
sudo tee "\${NGINX_SNIPPET}" >/dev/null <<'NGINX'
# kotonoha-japanese-learning → Node
server {
    listen 80;
    server_name japan.aidigitcloud.cn;

    location /.well-known/acme-challenge/ {
        root /var/www/certbot;
    }

    location / {
        return 301 https://\$host\$request_uri;
    }
}

server {
    listen 443 ssl;
    server_name japan.aidigitcloud.cn;

    ssl_certificate /etc/nginx/ssl/aidigitcloud.cn/fullchain.pem;
    ssl_certificate_key /etc/nginx/ssl/aidigitcloud.cn/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_ciphers HIGH:!aNULL:!MD5;
    ssl_prefer_server_ciphers on;

    client_max_body_size 12m;

    location / {
        proxy_pass http://127.0.0.1:8791;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_set_header Connection "";
        proxy_read_timeout 150s;
        proxy_send_timeout 150s;
    }
}
NGINX

sudo nginx -t
sudo systemctl reload nginx

if sudo -u ubuntu pm2 describe kotonoha-japanese-learning >/dev/null 2>&1; then
  sudo -u ubuntu pm2 restart kotonoha-japanese-learning --update-env
else
  sudo -u ubuntu pm2 start "\${REMOTE_DIR}/ecosystem.config.cjs"
fi
sudo -u ubuntu pm2 save

sleep 3
echo "==> Health"
curl -fsS "http://127.0.0.1:\${PORT}/api/health"
echo
curl -fsS -o /dev/null -w "HTTPS %{http_code}\\n" --resolve "\${DOMAIN}:443:127.0.0.1" "https://\${DOMAIN}/api/health" || true
sudo -u ubuntu pm2 status kotonoha-japanese-learning
rm -rf "\${STAGING}"
REMOTE

echo "==> Done → https://${DOMAIN}"
echo "    若公网打不开，请给 ${DOMAIN} 加 A 记录 → 111.228.6.222"
