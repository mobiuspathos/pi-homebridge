#!/usr/bin/env bash
set -euo pipefail

CONTAINER="${1:-homebridge}"
REPO_SPEC="${2:-github:mobiuspathos/pi-homebridge}"

if ! command -v docker >/dev/null 2>&1; then
  echo "Error: docker CLI not found. Run this on your Raspberry Pi host (or run 'npm --prefix /homebridge install ${REPO_SPEC}' inside the Homebridge UI Terminal)." >&2
  exit 1
fi

if ! docker inspect --format '{{.State.Running}}' "$CONTAINER" 2>/dev/null | grep -q '^true$'; then
  echo "Error: Docker container '${CONTAINER}' is not running." >&2
  echo "Usage: $0 [container-name] [npm-package-or-git-spec]" >&2
  exit 1
fi

echo "Installing ${REPO_SPEC} into container '${CONTAINER}' (/homebridge/node_modules)..."
docker exec "$CONTAINER" npm --prefix /homebridge install "$REPO_SPEC"

# Check if insecure mode (-I / HOMEBRIDGE_INSECURE=1) appears enabled
INSECURE_ENV="$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$CONTAINER" | grep '^HOMEBRIDGE_INSECURE=' || true)"
if [[ "$INSECURE_ENV" == "HOMEBRIDGE_INSECURE=1" ]]; then
  echo "[OK] HOMEBRIDGE_INSECURE=1 detected on container '${CONTAINER}'"
else
  echo "[WARN] HOMEBRIDGE_INSECURE=1 was not found in container env."
  echo "       Ensure Homebridge Insecure Mode (-I) is enabled in Homebridge UI"
  echo "       (Settings -> Startup & Environment -> Homebridge Insecure Mode)"
  echo "       or add HOMEBRIDGE_INSECURE=1 to your container environment."
fi

cat <<EOF

Next steps:
  1. Restart Homebridge (in the UI, or run: docker restart ${CONTAINER})
  2. Open Homebridge UI -> Plugins -> "Google Smart Home (Self-Hosted)" -> Settings:
       - Set Google Home Project ID (from Google Home Developer Console)
       - Set OAuth Linking Username and Password
       - (Optional) Set a 4-10 digit 2FA PIN for locks/garage/security systems
  3. Restart Homebridge once more and copy the generated OAuth Client ID and
     Client Secret from Homebridge Logs (also saved in /homebridge/google-selfhosted/credentials.json).
  4. On your Raspberry Pi host, expose port 3842 over HTTPS (zero Docker port changes needed with network_mode: host):
       sudo tailscale funnel --bg 3842
       tailscale funnel status
  5. (Optional) Drop your Google HomeGraph service-account.json into:
       <your-docker-homebridge-volume>/google-selfhosted/service-account.json
EOF
