# Becoming an Admin

Playdarr detects admins automatically from your media server — there is no separate admin password or user table to configure:

- **Plex (`MEDIA_SERVER=plex`):** the **owner** of the Plex server Playdarr is connected to.
- **Jellyfin / Emby (`MEDIA_SERVER=jellyfin` or `emby`):** any account with **Administrator** permission (`Policy.IsAdministrator`) on your Jellyfin or Emby server.

## How it works

1. **Plex:** at sign-in, Playdarr checks your `plex.tv` resources list for the server matching `PLEX_URL`'s machine identifier; if Plex marks it `owned`, the session is flagged as admin.
2. **Jellyfin / Emby:** at sign-in (username/password or Jellyfin Quick Connect), Playdarr checks `User.Policy.IsAdministrator` returned by your server.

The flag is stored **in the server-side session**, never in anything the browser can change. Every admin action (`/admin`, `/api/admin/*`, closing rooms, kicking viewers, cancelling anyone's schedule) is checked against it again on the server.

## What you get

- An **admin** badge by your name and an **Admin** button in the lobby.
- The [Admin Panel](Admin-Panel) at `/admin`.
- In any room you've joined: **all the host's controls**, alongside the host (who keeps the 👑): choose or change what's playing, start a vote, play/pause/seek (Live TV too), resync, countdown and intermission, room settings, the invite link, and *Host* to hand the seat to someone else. Plus kick buttons on every viewer and a *Close room (admin)* button.
- In the lobby: a viewer list with Kick buttons and *Close room* on every room card, and *Cancel* on every scheduled night.

Details of what you can and can't do to others are in [Moderation](Moderation).

## You don't see the admin controls?

Work down this list:

1. **Sign out and back in.** The flag is set only at sign-in. Sessions created before you upgraded, or before you became an admin/owner, don't have it. This is by far the most common cause.
2. **Check the account role.** On **Plex**, friends with shared access and managed Plex Home users are not admins — only the account that owns the server. On **Jellyfin / Emby**, make sure *Allow this user to manage the server* is checked on that user in your server dashboard.
3. **Check the logs** right after signing in:
   ```bash
   docker compose logs | grep -E "server owner|administrator|\[Auth\]"
   ```
   A healthy admin sign-in prints `signed in as server owner (admin)` (Plex) or `signed in as Jellyfin/Emby administrator`.
4. **Wrong server?** If `PLEX_URL`, `JELLYFIN_URL`, or `EMBY_URL` points at a *different* server, confirm the URL in `.env`.
5. **Hard-refresh** (Ctrl+F5) in case the browser cached an older script.

## Can there be more than one admin?

- **Plex:** admin is tied to server ownership (one owner account).
- **Jellyfin & Emby:** any user granted *Administrator* (`IsAdministrator`) on your server gets admin access in Playdarr.

If you want trusted friends to moderate rooms without making them server admins, make them **host** of that room: a host can already kick viewers and control playback in their own room (they can't kick an admin).

## Can an admin be locked out or kicked?

No. Nobody can kick the owner out of a room, and the owner can always close any room.
