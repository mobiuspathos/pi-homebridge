# homebridge-google-selfhosted

Self-hosted, **\$0/month** replacement for `homebridge-gsh` on a Raspberry Pi. Install it directly as a **Homebridge plugin** inside your existing Homebridge Docker container (Option 1 — recommended), or run it as a standalone `systemd` daemon (Option 2).

It connects locally to Homebridge over HAP insecure mode (`-I`) via `@homebridge/hap-client`—leaving Apple HomeKit 1-to-1 pairings completely untouched—and exposes supported accessories directly to Google Home Cloud-to-Cloud, the Gemini mobile app, and Gemini Live with zero third-party relay servers.

## Architecture

```text
Apple HomeKit ──(paired 1:1)──► Homebridge Docker (-I mode, network_mode: host)
                                  └── homebridge-google-selfhosted plugin
                                      (127.0.0.1:3842, OAuth 2.0, SYNC/QUERY/EXECUTE)
                                      (/homebridge/google-selfhosted/ persistence)
                                                ▲
                                 HTTPS (Tailscale Funnel or cloudflared on Pi host)
                                                │
                                                ▼
                              Google Home Cloud-to-Cloud (Draft Project)
                               + Optional HomeGraph API (Report State)
                                                │
                                                ▼
                               Google Home App ──► Gemini / Gemini Live
```

## Cost & Privacy Boundaries

- **Monthly cost**: **\$0/month** (no `homebridge-gsh` subscription, no Nabu Casa, no new Google Matter hub required). Tailscale Funnel personal tier is free; Google Home Developer Console Draft projects for personal use and HomeGraph API calls are free.
- **No third-party relay**: OAuth tokens, device catalogs, and state updates flow strictly between your Raspberry Pi and Google.
- **Localhost binding**: Listens on `127.0.0.1:3842` by default. Public HTTPS reaches it exclusively through Tailscale Funnel (or Cloudflare Tunnel)—no inbound router port forwarding.
- **Sensitive device protection**: Locks, Garage Door Openers, and Security Systems are hidden unless `twoFactorAuthPin` is set (or `allowUnprotectedSecurityDevices: true` is explicitly enabled).
- **Restart resilience**: Refresh tokens persist in `tokens.json` (mode `0600`), auto-generated OAuth credentials persist in `credentials.json` (mode `0600`), and the last-known-good `SYNC` catalog persists in `device-cache.json` so a temporary Homebridge restart never returns `devices: []` and wipes Google Home room assignments.

## Supported Device Types

| Homebridge HAP Service | Google Home Type | Traits / Notes |
| --- | --- | --- |
| `Switch` / `Outlet` | `SWITCH` / `OUTLET` | `OnOff` |
| `Lightbulb` | `LIGHT` | `OnOff`, `Brightness`, `ColorSetting` (HSV + Kelvin ↔ mireds) |
| `Fan` / `Fanv2` | `FAN` | `OnOff`, `FanSpeed` (percent, named `low`/`medium`/`high` or `speed 1..N`, `Reverse`) |
| `Thermostat` | `THERMOSTAT` | `TemperatureSetting` (wire values always Celsius) |
| `HeaterCooler` | `AC_UNIT` or `THERMOSTAT` | `OnOff`, `TemperatureSetting` (`showHeaterCoolerAsACUnit`) |
| `WindowCovering` / `Door` / `Window` | `BLINDS` / `DOOR` / `WINDOW` | `OpenClose` |
| `GarageDoorOpener` | `GARAGE` | `OpenClose` (2FA PIN required to open) |
| `LockMechanism` | `LOCK` | `LockUnlock` (2FA PIN required to unlock) |
| `SecuritySystem` | `SECURITYSYSTEM` | `ArmDisarm` (`STAY`/`AWAY`/`NIGHT`; 2FA PIN required to disarm) |
| `Television` | `TV` | `OnOff` |
| `TemperatureSensor` | `SENSOR` | `TemperatureControl` (query-only) |
| `HumiditySensor` | `SENSOR` | `HumiditySetting` (query-only) |
| `ContactSensor` | `SENSOR` | `OpenClose` (query-only) |
| `MotionSensor` | `SENSOR` | `OccupancySensing` |
| `SmokeSensor` / `CarbonMonoxideSensor` | `SENSOR` | `SensorState` |
| `Doorbell` | `DOORBELL` | `ObjectDetection` (press notifications via HomeGraph; no video) |

---

## Option 1 (Recommended for Docker on Raspberry Pi): Install as a Homebridge Plugin

### 1.1 Verify Homebridge Docker settings

- Make sure your Homebridge container uses `network_mode: host` (standard for `homebridge/homebridge`), Node.js `>= 22.12.0`, and **Insecure Mode (`-I`)** is enabled:
  - Homebridge UI: **Settings → Startup & Environment → Homebridge Insecure Mode → ON** (or set `HOMEBRIDGE_INSECURE=1` in your Docker Compose environment).
- Keep Homebridge on a trusted LAN/VLAN; `-I` allows local LAN clients with the 8-digit PIN to control accessories.

### 1.2 Install the plugin into your container

**From the Homebridge UI Terminal** (or `docker exec -it homebridge bash`):
```bash
npm --prefix /homebridge install github:mobiuspathos/pi-homebridge
```

**Or from the Raspberry Pi host** using the helper script (defaults to container name `homebridge`):
```bash
./scripts/install-docker-plugin.sh homebridge github:mobiuspathos/pi-homebridge
```

*(Because `"prepare": "npm run build"` is defined in `package.json`, npm compiles TypeScript automatically during installation—and `homebridge/homebridge` Docker already includes `git`.)*

Restart Homebridge from the UI (or `docker restart homebridge`).

### 1.3 Create a Google Home Developer Console Draft project (free)

1. Open [Google Home Developer Console](https://console.home.google.com/) and sign in with your personal Google account.
2. Click **Create a project** → name it (e.g. `My Homebridge`) → copy the **Project ID**.
3. Under **Cloud-to-cloud**, click **Add Cloud-to-cloud integration** → **Next: Develop** → **Next: Setup**.
4. Select the device types you expose and upload [`assets/app-icon-144.png`](assets/app-icon-144.png) (144×144 PNG).

### 1.4 Configure the plugin in Homebridge UI

1. Open Homebridge UI → **Plugins** → **Google Smart Home (Self-Hosted)** → **Settings**.
2. Fill in:
   - **Google Home Project ID**: the Project ID from step 1.3.
   - **OAuth Linking Username**: e.g. `admin`.
   - **OAuth Linking Password**: choose a strong password (hashed in memory on startup; or paste a pre-hashed `scrypt$...` string).
   - *(Optional)* **2FA PIN for Security Devices**: 4–10 digits if you want locks, garage doors, or security systems exposed.
   - **Homebridge PIN** and **child bridge PINs** are auto-detected from `/homebridge/config.json`.
   - **OAuth Client ID / Secret** are auto-generated and saved to `/homebridge/google-selfhosted/credentials.json` on first start if left blank.
3. Save and restart Homebridge. Check **Homebridge Logs** for the generated **Client ID** and **Client Secret** (and verify `Endpoints ready on http://127.0.0.1:3842`).

### 1.5 Expose HTTPS on your Raspberry Pi host (zero router port forwarding)

Because the official Homebridge Docker container uses `network_mode: host`, `127.0.0.1:3842` is already directly reachable on your Raspberry Pi host:

- **Option A — Tailscale Funnel (recommended, \$0/mo, no domain needed)**:
  ```bash
  # Install Tailscale if needed: curl -fsSL https://tailscale.com/install.sh | sh
  sudo tailscale up
  # Enable HTTPS & Funnel in the Tailscale admin console first, then:
  sudo tailscale funnel --bg 3842
  tailscale funnel status
  ```
  Note your HTTPS origin, e.g. `https://homebridge.tailXXXX.ts.net`.
- **Option B — Cloudflare Tunnel**: Copy `deploy/cloudflared-config.example.yml` to `~/.cloudflared/config.yml`, fill in your tunnel ID & hostname, and run `sudo cloudflared service install`.

### 1.6 Finish Google Home Developer Console URLs & optional HomeGraph

In **Account linking** & **Cloud fulfillment**:
- **Client ID** / **Client Secret**: paste the values logged in Homebridge Logs (or saved in `<docker-homebridge-volume>/google-selfhosted/credentials.json`).
- **Authorization URL**: `https://<YOUR-HTTPS-HOST>/oauth/authorize`
- **Token URL**: `https://<YOUR-HTTPS-HOST>/oauth/token`
- **Cloud fulfillment URL**: `https://<YOUR-HTTPS-HOST>/smarthome`
- **Scopes**: add `email` and `name`
- **HTTP basic auth header checkbox**: either checked or unchecked works (both are supported).
- Click **Save** and leave the integration in **Draft** (no review needed for personal use).

*(Optional, recommended for live state updates, doorbell notifications, and automatic syncing)*:
1. In [Google Cloud Console](https://console.cloud.google.com/), select the same project, search for **HomeGraph API**, and click **Enable**.
2. Go to **IAM & Admin → Service Accounts → Create Service Account** (role: `Service Account Token Creator`).
3. Open the service account → **Keys → Add Key → Create new key (JSON)**.
4. Save it on your Docker volume at `<your-docker-homebridge-volume>/google-selfhosted/service-account.json` (`chmod 600`) and restart Homebridge—the plugin auto-detects it.

### 1.7 Link Google Home & Gemini Live

1. **Google Home app** (same personal Google account):
   - Tap **Devices → + Add → Works with Google Home** → search `[test] <Your Integration Name>`.
   - Sign in with your plugin **OAuth Linking Username** and **Password**.
   - Assign devices to Rooms with clear, unique English names (avoid generic names like `"Light"`).
2. **Gemini mobile app** (same personal Google account):
   - Ensure **Keep Activity / Gemini Apps Activity** is **ON**.
   - Open **Menu → Customize (or More) → Connectors → Google Home → Connect**.
   - Mobile Gemini Live controls Google Home at **\$0/month** (personal accounts; availability varies by OS/region). Speaker-based Gemini Live requires Google Home Premium + compatible Nest/Google speaker hardware. Security actions (unlocking doors, disarming alarms, opening garage doors) are restricted or redirect to the Google Home app.

---

## Option 2: Standalone `systemd` Daemon on Raspberry Pi

If you prefer running outside Homebridge as a separate OS service:

```bash
git clone https://github.com/mobiuspathos/pi-homebridge.git
cd pi-homebridge
./scripts/install-pi.sh
npm run init-config -- --project-id <PROJECT_ID>
# Optional: save service-account.json in repo root (chmod 600)
sudo systemctl enable --now pi-homebridge-google
sudo tailscale funnel --bg 3842
npm run doctor
npm run list-devices
```

| CLI Command | Purpose |
| --- | --- |
| `npm run init-config` | Interactively write `config.json` (mode `0600`) with random OAuth credentials |
| `npm run hash-password` | Generate an `scrypt$<salt>$<hash>` string for `oauthPassword` / `oauth.passwordHash` |
| `npm run doctor` | Check Node version, config, `-I` mode, HomeGraph key, OAuth link, health endpoint, tunnel, and HAP |
| `npm run list-devices` | Discover HAP services and print Google type, stable ID, room hint, and filter status |
| `npm run request-sync` | Manually trigger a HomeGraph `requestSync` |

---

## Verification Checklist

- [ ] `curl -s http://127.0.0.1:3842/healthz` and `curl -s https://<YOUR-HTTPS-HOST>/healthz` return `{"ok":true,...}`.
- [ ] Apple HomeKit still toggles devices normally with zero pairing disruption.
- [ ] Every intended Homebridge device appears online in the Google Home app; filtered devices are excluded.
- [ ] In **Gemini Live** (waveform icon), test commands per device class (e.g. `"Turn on <Lamp>"`, `"Dim <Lamp> to 40%"`, `"Set <Fan> to medium"`, `"Set <Thermostat> to 70"`) and verify real device actuation.
- [ ] Restart the Homebridge container (`docker restart homebridge`) or reboot the Pi (`sudo reboot`); after `discoveryWaitSeconds` (default `30`s in plugin mode / `60`s standalone), confirm devices stay online in their original rooms without re-linking.

## Troubleshooting Matrix

| Symptom | Cause | Fix |
| --- | --- | --- |
| Plugin logs `"not configured yet"` | `projectId` or `oauthPassword` missing | Fill both in Homebridge UI → Plugins → Google Smart Home (Self-Hosted) → Settings |
| `0 services` discovered | Homebridge `-I` mode off, wrong PIN, or mDNS blocked | Enable Insecure Mode (`HOMEBRIDGE_INSECURE=1` / `-I`), verify PIN, confirm `network_mode: host` |
| `EADDRINUSE` on port `3842` | Standalone daemon and plugin running simultaneously, or port conflict | Run only one mode, or change `port` in plugin Settings and update `tailscale funnel` |
| Google Home says `"Could not reach [test] ..."` | Tunnel down, wrong URL path, or `clientId`/`clientSecret` mismatch | Check `tailscale funnel status`, verify `/oauth/authorize`, `/oauth/token`, `/smarthome`, and check Homebridge Logs |
| Devices reset to unassigned after reboot | Slow-starting plugin changed discovery timing | Increase `discoveryWaitSeconds` (e.g. `60`–`120`s); `device-cache.json` prevents empty `SYNC` wipes |
| Works in Google Home app, fails in Gemini Live | `Keep Activity` off, wrong account, or Live rollout/security limit | Enable `Keep Activity`, confirm matching personal account and `Google Home` connector; test `@Google Home ...` in standard Gemini |
| Locks/garage missing from Google Home | Hidden by default safety guard | Set `twoFactorAuthPin` (4–10 digits), restart Homebridge, and re-sync |

## Development

```bash
npm run typecheck
npm run build
npm test
npm pack --dry-run
```
