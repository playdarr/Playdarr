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

1. **Sign out and back in.** The flag is set only at sign-in. Sessions created before you upgraded, or before you became the owner, don't have it. This is by far the most common cause.
2. **Check you used the owning account.** Friends who have access to your server are not admins, and neither is a managed user in your Plex Home — only the account that owns the server.
3. **Check the logs** right after signing in:
   ```bash
   docker compose logs | grep -E "server owner|\[Auth\]"
   ```
   A healthy admin sign-in prints `signed in as server owner (admin)`.
4. **Wrong server?** If `PLEX_URL` points at a *different* Plex server from the one your account owns, you'll get in as a normal user (or be refused). Confirm the URL.
5. **Hard-refresh** (Ctrl+F5) in case the browser cached an older script.

## Can there be more than one admin?

Not today: admin is tied to Plex ownership. If you want trusted friends to moderate rooms, make them **host** of that room: a host can already kick viewers and control playback in their own room (they can't kick the owner). Ask if you'd like a configurable admin list added.

## Can an admin be locked out or kicked?

No. Nobody can kick the owner out of a room, and the owner can always close any room.
