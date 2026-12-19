#!/usr/bin/env bash
set -euo pipefail

INSTALL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SERVICE_NAME="pi-homebridge-google"
SERVICE_USER="${SUDO_USER:-$(id -un)}"
SERVICE_DST="/etc/systemd/system/${SERVICE_NAME}.service"

# Prefer the official Homebridge Raspberry Pi Image bundled Node runtime if present
if [[ -x "/opt/homebridge/bin/node" ]]; then
  NODE_BIN="/opt/homebridge/bin/node"
  NPM_BIN="/opt/homebridge/bin/npm"
elif command -v node >/dev/null 2>&1; then
  NODE_BIN="$(command -v node)"
  NPM_BIN="$(command -v npm)"
else
  echo "Error: Node.js not found. Install Node.js >= 22.12.0 or use the official Homebridge Pi image." >&2
  exit 1
fi

NODE_VER="$("$NODE_BIN" -p 'process.versions.node')"
NODE_MAJOR="${NODE_VER%%.*}"
NODE_REST="${NODE_VER#*.}"
NODE_MINOR="${NODE_REST%%.*}"

if (( NODE_MAJOR < 22 || (NODE_MAJOR == 22 && NODE_MINOR < 12) )); then
  echo "Error: Found Node.js v${NODE_VER} at ${NODE_BIN}, but >= 22.12.0 is required." >&2
  exit 1
fi

echo "Using Node.js v${NODE_VER} (${NODE_BIN})"
echo "Install directory: ${INSTALL_DIR}"
echo "Service user: ${SERVICE_USER}"

export PATH="$(dirname "$NODE_BIN"):$PATH"

# Install dependencies and compile TypeScript
cd "$INSTALL_DIR"
if [[ -f package-lock.json ]]; then
  "$NPM_BIN" ci
else
  "$NPM_BIN" install
fi
"$NPM_BIN" run build

mkdir -p "$INSTALL_DIR/data"
chmod 700 "$INSTALL_DIR/data"

# Render and install systemd service unit
if [[ "$(id -u)" -eq 0 ]]; then
  SUDO=""
else
  SUDO="sudo"
fi

TMP_UNIT="$(mktemp)"
trap 'rm -f "$TMP_UNIT"' EXIT
sed \
  -e "s|__NODE_BIN__|${NODE_BIN}|g" \
  -e "s|__INSTALL_DIR__|${INSTALL_DIR}|g" \
  -e "s|__SERVICE_USER__|${SERVICE_USER}|g" \
  "${INSTALL_DIR}/deploy/pi-homebridge-google.service" > "$TMP_UNIT"

$SUDO install -m 644 "$TMP_UNIT" "$SERVICE_DST"
$SUDO systemctl daemon-reload
echo "Installed systemd unit: ${SERVICE_DST}"

# Check Homebridge insecure mode (-I)
if [[ -f /etc/default/homebridge ]]; then
  if grep -q -- '-I' /etc/default/homebridge; then
    echo "[OK] Homebridge insecure mode (-I) detected in /etc/default/homebridge"
  else
    echo "[WARN] '-I' flag not found in /etc/default/homebridge."
    echo "       Enable Homebridge Insecure Mode in Homebridge UI (Settings -> Startup & Environment)"
    echo "       or add HOMEBRIDGE_OPTS=\"-I\" to /etc/default/homebridge and restart Homebridge."
  fi
else
  echo "[INFO] /etc/default/homebridge not found; ensure Homebridge runs in insecure mode (-I)."
fi

cat <<EOF

Next steps:
  1. Generate config.json (if not already present):
       ${NODE_BIN} ${INSTALL_DIR}/dist/cli.js init-config
  2. (Optional) Save your Google HomeGraph service account key to:
       ${INSTALL_DIR}/service-account.json
     and run: chmod 600 ${INSTALL_DIR}/service-account.json
  3. Enable and start the daemon:
       sudo systemctl enable --now ${SERVICE_NAME}
  4. Expose HTTPS to Google via Tailscale Funnel (recommended, \$0/mo):
       sudo tailscale funnel --bg 3842
       tailscale funnel status
     (Or configure Cloudflare Tunnel using deploy/cloudflared-config.example.yml)
  5. Run diagnostics and inspect discovered devices:
       ${NODE_BIN} ${INSTALL_DIR}/dist/cli.js doctor
       ${NODE_BIN} ${INSTALL_DIR}/dist/cli.js list-devices
EOF
