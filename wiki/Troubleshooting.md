# Troubleshooting

Start with the logs. Most problems show up there:

```bash
docker compose logs --tail 100
docker compose logs -f                       # follow live
docker compose logs | grep -E "Auth|Webhooks|Scheduler|Room|Vote|HDHR"
```

## Signing in

| Symptom | Cause and fix |
|---|---|
| Sign in "works" then returns to the login page | `COOKIE_SECURE=true` while using plain `http://`, or the reverse. Match `COOKIE_SECURE` to how you actually serve the site, then recreate the container |
| `…/login?error=access` | That Plex account doesn't have access to **your** server. Share the library with them in Plex, or check `PLEX_URL` points at the right server |
| `…/login?error=auth` right after approving in Plex | The sign-in finished in a different browser, or on a different address, from where it started (the PIN is tied to the browser's cookie). Start from your `APP_URL` address. If `APP_URL` is right and it still happens, check the reverse proxy passes the `Host` header through |
| `…/login?error=plex` or `error=no_token` | Playdarr couldn't reach plex.tv, or the sign-in wasn't completed. Check outbound internet from the container and try again |
| "Invalid Jellyfin/Emby username or password" | Double-check credentials against your local Jellyfin/Emby web UI |
| "Could not reach Jellyfin/Emby server" | Check `JELLYFIN_URL` / `EMBY_URL` is a LAN address reachable from the Playdarr container (see [Media Server Setup](Media-Server-Setup#testing-connectivity-from-inside-the-container)) |
| "Quick Connect is unavailable or turned off" | Enable Quick Connect in Jellyfin (*Dashboard → General → Quick Connect*), or sign in with username & password |
| Server won't start: "SESSION_SECRET … at least 32 characters" | Set a longer `SESSION_SECRET` |
| Server won't start: "PLEX_CLIENT_ID env var must be set" | Add any stable string as `PLEX_CLIENT_ID` (only required when `MEDIA_SERVER=plex`) |
| Redirect goes to the wrong address after Plex login | `APP_URL` is wrong. It must be the address people actually use |
| Everyone is signed out after a restart | `SESSION_SECRET` changed, or the data volume was lost |

## Admin

| Symptom | Cause and fix |
|---|---|
| No admin badge / Admin button | Sign out and back in with the Plex **server owner** account or a Jellyfin/Emby **administrator** account — see [Becoming an Admin](Becoming-an-Admin) |
| Live TV is locked / shows `Plex only` in Settings | Live TV rooms are only supported with Plex (`MEDIA_SERVER=plex`) and are automatically disabled on Jellyfin and Emby |
| `/admin` bounces to the lobby | Not signed in as the owner |
| An API call returns `403 Server owner only` | Same: the session isn't admin |
| No 📎 (image) button in chat | Image uploads are off for that person: Settings → *Chat & moderation* → *Image uploads in chat* |
| No GIF button in chat | Set `GIPHY_API_KEY` in `.env` and restart. If searches start failing, the beta key may have hit its hourly limit |
| "Allow pop-ups…" when popping out chat | Allow pop-ups for your Playdarr address in the browser |
| A word is masked or a name refused that shouldn't be | Add it to *Always allow these words* in Settings → Moderation |
| *Kick* does nothing to a host | By design — close the room instead |

## Rooms and playback

| Symptom | Cause and fix |
|---|---|
| Video won't load / endless spinner | Check your media server is reachable from the container (see [Media Server Setup](Media-Server-Setup#testing-connectivity-from-inside-the-container)). On Jellyfin/Emby, also verify `JELLYFIN_API_KEY` / `EMBY_API_KEY` is valid and the server can transcode that file |
| Posters/artwork missing | Same media server connectivity or API key issue |
| Audio sounds slowed, deep or warbly until you refresh | The page was nudging its playback speed to stay in sync and the speed didn't return to normal (it used to stick when a viewer was promoted to host). Fixed; if you still see it, open the browser console and run `document.getElementById('video-player').playbackRate` — anything other than `1` while the room is in sync is a bug worth reporting |
| One viewer is behind, or the room feels out of step | The host can press **⟳ Force resync** (under the message box): everyone pauses at the host's position, a 2-second countdown runs, and all resume together. It's limited to once every 10 seconds |
| Viewers drift out of sync | Check the viewer list's `+0.3s`-style badges; persistent red usually means a weak connection on that viewer |
| Chat or sync stops behind a proxy | The proxy isn't forwarding WebSockets. It needs `Upgrade`/`Connection: upgrade` headers and long read timeouts (see the NGINX sample in the README) |
| Room vanished | Rooms close ~30 s after the host leaves with no one to take over, and on every container restart |
| Guest can't join: "Invite expired" | One-off night cancelled or room closed. Recurring nights keep their link until the series is cancelled |
| Guest sees "Waiting for the host" on a scheduled night | A guest can't be the first in; a signed-in server user has to open the room first |

## Scheduling

| Symptom | Cause and fix |
|---|---|
| Scheduled night didn't open | Server was down more than 6 hours past the start time — a recurring night skips to the next one, a one-off is dropped. Check `docker compose logs | grep Scheduler` |
| Time is off by an hour in a calendar app | Older calendar clients and time zones; the Playdarr schedule itself keeps local time across DST |
| Skipped the wrong night | There's no undo; cancel the series and re-create it, or wait — the next occurrence follows the usual interval |

## Webhooks

See the [troubleshooting table on the webhooks page](Webhooks-and-Notifications#troubleshooting-webhooks). Quick checks: *Send test* works? *Enabled* ticked? Right events ticked? `APP_URL` set?

## Live TV

See [Live TV Administration](Live-TV-Administration#troubleshooting-live-tv).

## Always-on rooms

See [Always-On Rooms](Always-On-Rooms#troubleshooting).

## Voting and "Recently added"

| Symptom | Cause and fix |
|---|---|
| "Only N movies match those filters" | Loosen the vote filters (fewer genres, longer maximum length, wider years) |
| Vote button missing | It's host-only and for **movie** rooms |
| *Recently added* strip empty | Plex unreachable, or the room type is turned off (`ROOM_TYPE_MOVIE` / `ROOM_TYPE_TV`) |
| Clicking a card says it couldn't load the title | Plex couldn't return that item (moved or removed). Refresh; the list caches for about 2 minutes |

## Performance

| Symptom | Cause and fix |
|---|---|
| "You can pause again in Ns" (Live TV) | The pause cooldown (default 10 s between pauses) stopped a too-quick second pause. Wait the few seconds, or change or turn it off under Admin → Settings → Live TV pause cooldown |
| "Live TV is full right now" | You've reached `LIVETV_MAX_ROOMS` (default 2), which counts channels: a split-view room uses one per tile. Wait for a room to end or a tile to be removed, or raise it in `.env` (up to your tuner count and what your CPU/GPU can encode) |
| "Not enough Live TV tuners free for N channels" | Adding a split-view tile needs a free tuner. Remove a tile, wait for another Live TV room to end, or raise `LIVETV_MAX_ROOMS` |
| No *+ Add a channel* in a Live TV room | Split view is off (`LIVETV_SPLIT_MAX` = 1, Settings → Live TV split view), `LIVETV_MAX_ROOMS` is 1, or Live TV is using the Plex DVR source instead of an HDHomeRun |
| "Channel X has no audio, so it can't be shown in split view" | Every tile needs a sound track; pick a different channel |
| High CPU during Live TV | Software encoding is about one core per room (a split-view room is still one encode, plus decoding each extra channel) — use [GPU encoding](Live-TV-Administration#hardware-encoding-intel-or-amd-igpu) |
| Disk filling | Live TV recordings are ~3–4 GB per room-hour; close idle Live TV rooms; they're deleted on close and at startup |

## Still stuck?

Collect these and open an issue on GitHub (hide tokens and webhook URLs):

- the output of `docker compose logs --tail 200`,
- your `.env` **with secrets removed**,
- what you did, what you expected, and what happened.
