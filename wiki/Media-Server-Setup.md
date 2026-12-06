# Media Server Setup (Plex · Jellyfin · Emby)

Playdarr connects to **one** media server at a time, chosen by `MEDIA_SERVER` in `.env`:

| Feature | Plex (`MEDIA_SERVER=plex`) | Jellyfin (`MEDIA_SERVER=jellyfin`) | Emby (`MEDIA_SERVER=emby`) |
|---|---|---|---|
| **Default when unset** | Yes | — | — |
| **Sign-in** | Plex OAuth (+ `plex.tv/link` TV code) | Username/password + Quick Connect | Username/password |
| **Admin detection** | Plex server owner (`owned`) | Any Jellyfin administrator (`IsAdministrator`) | Any Emby administrator (`IsAdministrator`) |
| **Movies & TV shows** | Yes | Yes | Yes |
| **Movie Vote & Recently Added** | Yes | Yes | Yes |
| **Per-viewer subtitles (`CC`)** | Yes (+ Plex OpenSubtitles search) | Yes (+ Jellyfin subtitle plugins) | Yes (+ Emby subtitle plugins) |
| **YouTube rooms & Guests** | Yes | Yes | Yes |
| **Live TV rooms & Split View** | **Yes** | Not supported (disabled) | Not supported (disabled) |

> **Heads-up:** Live TV rooms are **Plex only**. When `MEDIA_SERVER` is set to `jellyfin` or `emby`, Live TV rooms and settings are automatically disabled and locked in **Admin → Settings**.

---

## Common `.env` settings (required for all servers)

Every Playdarr install starts from `.env.example`:

```bash
cp .env.example .env
```

Set these four values regardless of which media server you use:

```env
SESSION_SECRET=<64-hex-char random string>
APP_URL=https://playdarr.yourdomain.com   # or http://localhost:3000 for local testing
COOKIE_SECURE=true                        # false for plain http://
PORT=3000
```

Generate a strong `SESSION_SECRET`:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

> **Always use a LAN address** for `PLEX_URL`, `JELLYFIN_URL`, or `EMBY_URL` — never your public domain — so HLS transcoding traffic stays on your local network.
> - Docker Desktop (Windows / macOS) on the same machine: `http://host.docker.internal:<port>`
> - Linux host (direct install or host-networked server): `http://host.docker.internal:<port>` or the host's LAN IP (e.g. `http://192.168.1.100:<port>`)
> - Separate machine on your LAN: `http://<server-lan-ip>:<port>`

---

## Option A: Setting up Plex

Plex is the default backend (`MEDIA_SERVER=plex`, or omit `MEDIA_SERVER`).

### 1. Get your Plex token
1. Open **Plex Web** signed in as the **server owner**.
2. Open any movie or episode → click **⋯** → **Get Info** → **View XML**.
3. Copy the value after `X-Plex-Token=` at the end of the URL in your browser's address bar.

*(See Plex's guide ["Finding an authentication token"](https://support.plex.tv/articles/204059436-finding-an-authentication-token-x-plex-token/) for other methods.)*

### 2. Configure `.env`

```env
MEDIA_SERVER=plex
PLEX_URL=http://host.docker.internal:32400
PLEX_TOKEN=your-plex-token-here
PLEX_CLIENT_ID=playdarr-my-server
```

- `PLEX_CLIENT_ID` can be any unique, stable string (Playdarr sends it during Plex OAuth and refuses to start without it). Keep it the same once set.

### 3. Verify connectivity & start Playdarr

```bash
# Confirm your host can reach Plex on the LAN
curl -s http://192.168.1.100:32400/identity

# Start Playdarr
docker compose up -d
```

### 4. Sign in
1. Open your `APP_URL` and click **Sign in with Plex**.
2. Sign in with the Plex account that **owns** the server — you'll get the amber **admin** badge and the **Admin** button automatically.
3. Anyone else who has access to your Plex server can sign in with their own Plex account and create rooms; guests can join any room via an invite link without a Plex account.

### 5. Optional: Live TV
Plex is the only backend that supports Live TV rooms. See [Live TV Administration](Live-TV-Administration) to wire up an HDHomeRun tuner or Plex DVR.

---

## Option B: Setting up Jellyfin

### 1. Create a Jellyfin API key
1. Open your Jellyfin web UI as an administrator (usually `http://<server-ip>:8096`).
2. Go to **Dashboard → Advanced → API Keys** (or **Dashboard → API Keys** on Jellyfin 10.10+).
3. Click **`+`**, name it `Playdarr`, and copy the generated API key.

### 2. Configure `.env`

```env
MEDIA_SERVER=jellyfin
JELLYFIN_URL=http://host.docker.internal:8096
JELLYFIN_API_KEY=your-jellyfin-api-key
# Optional: specific admin user ID to browse libraries as (auto-detected if omitted)
# JELLYFIN_USER_ID=
```

*(You can remove or leave the `PLEX_*` variables commented out when `MEDIA_SERVER=jellyfin`.)*

### 3. Verify connectivity & start Playdarr

```bash
# Confirm your host can reach Jellyfin on the LAN
curl -s http://192.168.1.100:8096/System/Info/Public

# Start Playdarr (use --force-recreate if you edited .env)
docker compose up -d --force-recreate
```

### 4. Sign in
1. Open your `APP_URL` — Playdarr automatically switches the login page to **Jellyfin username & password** (and shows **Use Quick Connect**).
2. Sign in with any Jellyfin user on that server. Any account with **Allow this user to manage the server** (`IsAdministrator`) automatically receives Playdarr **admin** access.
3. **Optional — Quick Connect:** If Quick Connect is enabled in Jellyfin (*Dashboard → General → Quick Connect*), users can click **Use Quick Connect** on the Playdarr login screen and approve the 6-digit code in their Jellyfin app.

### 5. Optional: On-demand subtitles
Per-viewer embedded and external (`.srt` / `.vtt` / `.ass`) text subtitles work out of the box. To let viewers search and download new subtitles from the in-player **CC** menu, install a subtitle plugin (such as **Open Subtitles**) in Jellyfin (*Dashboard → Plugins → Catalog*).

---

## Option C: Setting up Emby

### 1. Create an Emby API key
1. Open your Emby web UI as an administrator (usually `http://<server-ip>:8096`).
2. Go to **Settings (gear icon) → Advanced → API Keys**.
3. Click **`+ New Api Key`**, name it `Playdarr`, and copy the generated key.

### 2. Configure `.env`

```env
MEDIA_SERVER=emby
EMBY_URL=http://host.docker.internal:8096
EMBY_API_KEY=your-emby-api-key
# Optional: specific admin user ID to browse libraries as (auto-detected if omitted)
# EMBY_USER_ID=
```

*(You can remove or leave the `PLEX_*` variables commented out when `MEDIA_SERVER=emby`.)*

### 3. Verify connectivity & start Playdarr

```bash
# Confirm your host can reach Emby on the LAN
curl -s http://192.168.1.100:8096/System/Info/Public

# Start Playdarr (use --force-recreate if you edited .env)
docker compose up -d --force-recreate
```

### 4. Sign in
1. Open your `APP_URL` — Playdarr automatically switches the login page to **Emby username & password**.
2. Sign in with any Emby user on that server. Any account with **Allow this user to manage the server** (`IsAdministrator`) automatically receives Playdarr **admin** access.

### 5. Optional: On-demand subtitles
Per-viewer embedded and external text subtitles work out of the box. To enable in-player **CC** subtitle search/download, configure the **Open Subtitles** plugin in Emby (*Settings → Plugins*).

---

## Switching media servers later

1. Update `MEDIA_SERVER` and the corresponding URL/token/API key in `.env`.
2. Recreate the container (a plain `docker compose restart` does not re-read `.env`):
   ```bash
   docker compose up -d --force-recreate
   ```
3. Have users sign out and sign back in against the new server.

## Testing connectivity from inside the container

If Playdarr starts but libraries are empty or videos fail to load, test whether the **container itself** can reach your media server:

```bash
# Plex
docker exec playdarr node -e "require('axios').get(process.env.PLEX_URL+'/identity').then(r=>console.log('OK',r.status)).catch(e=>console.log('FAIL',e.message))"

# Jellyfin
docker exec playdarr node -e "require('axios').get(process.env.JELLYFIN_URL+'/System/Info/Public').then(r=>console.log('OK',r.status,r.data.Version)).catch(e=>console.log('FAIL',e.message))"

# Emby
docker exec playdarr node -e "require('axios').get(process.env.EMBY_URL+'/System/Info/Public').then(r=>console.log('OK',r.status,r.data.Version)).catch(e=>console.log('FAIL',e.message))"
```
