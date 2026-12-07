# Admin Panel

Open it from the **Admin** button in the lobby header, or go straight to `/admin`. Anyone who isn't the server owner is redirected to the lobby (and API calls get `403 Server owner only`).

The page has seven sections, plus dedicated [Performance](#performance-dashboard) (`/admin/performance`) and [Settings](Settings-Page) (`/admin/settings`) pages. Everything refreshes live or on a timer, so you can leave it open.

## Server health

A live operational snapshot (refreshes every 5 seconds, with a manual *Refresh* button):

- **Rooms & Viewers** — open rooms, total viewers, buffering count, and active sockets;
- **Live TV Tuners** — active channels vs. `LIVETV_MAX_ROOMS`, plus source (`HDHR` / `Plex DVR`) and GPU encoder status (`VAAPI` vs. `x264`). Shows `Plex only` when connected to Jellyfin or Emby;
- **DVR Disk** — total disk space used by rolling Live TV buffers across open rooms (`Plex only` on Jellyfin/Emby);
- **Plex / Jellyfin / Emby Transcodes** — active media transcode sessions and cached manifests;
- **Server** — process uptime, RSS memory, Playdarr version, and Node version;
- **Per-room breakdown** — encoder badge, DVR duration/size, and per-viewer sync drift / buffering chips for active rooms.

## Custom emojis & reactions

Server-wide emojis managed by the owner and immediately pushed live to every open room:

| Control | What it does |
|---|---|
| *+ Add emoji* | Upload an image (PNG, JPEG, WebP or GIF, up to 2 MB — resized to 128×128 WebP, animated GIF/WebP kept, SVG refused) or add a Unicode emoji with a `:shortcode:` name |
| *★ Reaction* / *☆ Chat only* | Toggles whether the emoji also appears in the video reaction bar and chat reaction picker (all custom emojis work inline in chat via `:name:`, autocomplete, and the chat `☺` picker) |
| *Delete* | Removes the emoji and deletes its stored WebP file |

Up to 60 custom emojis are supported alongside the 6 built-in reactions.

## Webhooks

Send notifications to Discord or any JSON endpoint. Full walkthrough: [Webhooks and Notifications](Webhooks-and-Notifications).

| Control | What it does |
|---|---|
| *+ Add webhook* | Opens the form: name, type, URL, which events, reminder lead time, enabled |
| *Send test* | Posts a sample reminder to that webhook right now and shows the result |
| *Edit* | Change anything. **Leave the URL blank to keep the current one** |
| *Delete* | Removes it |
| Status line | Last delivery result and time (`✓ HTTP 204` is success; a red `✕` shows the failure) |

The URL itself is never shown again after you save it (it's a secret). You only see a short hint such as `discord.com/…Ttoken`.

## Live rooms

Every open room, updated in real time:

- room name, type, host, what's playing, viewer count;
- each viewer as a chip. Click the **✕** on a chip to **kick and block** that person from the room (not shown for the host or other admins);
- *Open* jumps into the room; *Close room* ends it for everyone.

## Always-on rooms

Rooms you pin open so they exist with nobody in them (a standing Live TV channel, a drop-in movie room). Add one with *+ Add room*; each row shows whether it's empty or who's hosting, with *Open*, *Copy link* and *Remove*. Live TV ones tune only when someone arrives. Full details: [Always-On Rooms](Always-On-Rooms).

## People

Every **media server account** (Plex, Jellyfin, or Emby) that has signed in:

- avatar, nickname (or account name if they never set one), a green dot if they're connected right now;
- last seen, sign-in count, first-seen date;
- search box to filter by name or nickname;
- *Rename* sets someone's nickname (applies at once); *Reset nickname* appears when someone has set one. See [Moderation](Moderation#nicknames).

Guests are not listed: each invite gives them a throwaway identity.

## Scheduled & recurring

Every upcoming watch night:

- next occurrence shown in the night's own timezone, plus a *repeats weekly / every 2 weeks* badge;
- *Copy link* (the standing invite link), *Skip next* (recurring only), *Cancel* / *Cancel series*.

See [Scheduling and Recurring Nights](Scheduling-and-Recurring-Nights).

## Performance dashboard

**Admin → Performance** (`/admin/performance`) is a dedicated live telemetry dashboard for server admins, updating every 2 seconds over Socket.io (only while the page is open) with a 5-minute rolling history:

- **CPU** — host or Docker container cgroup CPU % alongside Playdarr's Node.js process CPU % (so you can immediately separate Node overhead from child `ffmpeg` Live TV encoding);
- **Memory** — cgroup-aware container/host RAM usage, Node RSS, and V8 heap;
- **Streaming bandwidth** — live outbound (to viewers) and inbound (from your media server) Mbps measured across Playdarr's HLS proxy and Live TV DVR segments, plus Linux container NIC totals when available;
- **GPU (when available)** — automatically detects NVIDIA GPUs (`nvidia-smi` utilization, video encoder %, VRAM, temperature), Linux AMD GPUs (sysfs), or Intel/AMD `/dev/dri` VAAPI render nodes; falls back cleanly to a Storage & GPU summary card on CPU-only hosts;
- **Media server live sessions & transcodes** — queries Plex (`/status/sessions`) or Jellyfin/Emby (`/Sessions`) to show active streams, Direct Play vs. Transcode decisions, video/audio codecs, HW decode/encode vs. SW CPU badges, bitrate, transcode speed, and throttling;
- **Active rooms & per-room bandwidth** — per-room outbound Mbps, total bytes sent, viewer sync drift / buffering chips, connected phone companions, and Live TV DVR storage;
- **Pause / Resume** — freeze the live 2-second charts at any time to inspect a spike.

## Settings page

**Admin → Settings** (`/admin/settings`) lets you change the server's configuration without editing `.env`. See [Settings Page](Settings-Page) for how it works.

## What isn't here (yet)

- Editing a scheduled night's time (cancel and recreate it).
- Banning someone from *all* rooms, or from the app. Blocks are per room and last until the room closes.
- Managing the underlying Plex, Jellyfin, or Emby server itself. That's what your media server's own dashboard is for.
