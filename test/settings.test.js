'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SETTINGS_PATH = require.resolve('../src/settings');

function loadSettingsFresh() {
  delete require.cache[SETTINGS_PATH];
  return require('../src/settings');
}

describe('settings', () => {
  let tmpDir;
  let savedEnv;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'playdarr-settings-'));
    savedEnv = { ...process.env };
    process.env.DATA_PATH = tmpDir;
    for (const key of [
      'MEDIA_SERVER',
      'ROOM_TYPE_MOVIE', 'ROOM_TYPE_TV', 'ROOM_TYPE_YOUTUBE', 'ROOM_TYPE_LIVETV',
      'WORD_FILTER', 'LIVETV_MAX_ROOMS', 'LIVETV_BUFFER_SEC', 'LIVETV_UPSCALE',
      'LIVETV_VIDEO_ARGS', 'DEFAULT_TIMEZONE', 'PLEX_TOKEN',
    ]) {
      delete process.env[key];
    }
  });

  afterEach(() => {
    delete require.cache[SETTINGS_PATH];
    for (const k of Object.keys(process.env)) {
      if (!(k in savedEnv)) delete process.env[k];
    }
    Object.assign(process.env, savedEnv);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('persists and reloads boolean, int, select, and text overrides across restarts', () => {
    const s1 = loadSettingsFresh();
    assert.equal(s1.get('roomLivetv').value, false);
    assert.equal(s1.get('wordFilter').value, true);

    s1.set('roomLivetv', true);
    s1.set('wordFilter', false);
    s1.set('maxLiveTvRooms', 4);
    s1.set('upscale', '1080');
    s1.set('defaultTimezone', 'America/Los_Angeles');

    // Simulate process restart: clear env vars applied by s1 and reload from settings.json
    delete process.env.ROOM_TYPE_LIVETV;
    delete process.env.WORD_FILTER;
    delete process.env.LIVETV_MAX_ROOMS;
    delete process.env.LIVETV_UPSCALE;
    delete process.env.DEFAULT_TIMEZONE;

    const s2 = loadSettingsFresh();
    assert.equal(s2.get('roomLivetv').value, true);
    assert.equal(s2.get('roomLivetv').source, 'ui');
    assert.equal(process.env.ROOM_TYPE_LIVETV, 'true');

    assert.equal(s2.get('wordFilter').value, false);
    assert.equal(s2.get('wordFilter').source, 'ui');
    assert.equal(process.env.WORD_FILTER, 'false');

    assert.equal(s2.get('maxLiveTvRooms').value, 4);
    assert.equal(s2.get('upscale').value, '1080');
    assert.equal(s2.get('defaultTimezone').value, 'America/Los_Angeles');
  });

  it('locks settings defined in the environment and gives .env precedence over settings.json', () => {
    fs.writeFileSync(path.join(tmpDir, 'settings.json'), JSON.stringify({ roomLivetv: 'true', maxLiveTvRooms: '6' }));
    process.env.ROOM_TYPE_LIVETV = 'false';

    const s = loadSettingsFresh();
    assert.equal(s.get('roomLivetv').value, false);
    assert.equal(s.get('roomLivetv').locked, true);
    assert.equal(s.get('roomLivetv').source, 'env');
    assert.equal(s.get('maxLiveTvRooms').value, 6);
    assert.equal(s.get('maxLiveTvRooms').locked, false);

    assert.throws(() => s.set('roomLivetv', true), err => err.status === 409);
    assert.throws(() => s.reset('roomLivetv'), err => err.status === 409);
  });

  it('ignores corrupted saved values in settings.json without crashing', () => {
    fs.writeFileSync(path.join(tmpDir, 'settings.json'), JSON.stringify({
      roomLivetv: 'not-a-bool',
      maxLiveTvRooms: '999',
      upscale: '720',
    }));

    const s = loadSettingsFresh();
    assert.equal(s.get('roomLivetv').value, false);
    assert.equal(s.get('maxLiveTvRooms').value, 2);
    assert.equal(s.get('upscale').value, '720');
  });

  it('validates inputs, fires onChange hooks, resets to defaults, and never exposes secrets', () => {
    process.env.PLEX_TOKEN = 'super-secret-token';
    const s = loadSettingsFresh();

    const secretView = s.get('plexToken');
    assert.equal(secretView.configured, true);
    assert.equal('value' in secretView, false);

    assert.throws(() => s.set('roomLivetv', 'true'));
    assert.throws(() => s.set('maxLiveTvRooms', 0));
    assert.throws(() => s.set('defaultTimezone', 'Not/A_Zone'));
    assert.throws(() => s.set('videoArgs', '-i /etc/passwd'));

    let fired = 0;
    s.onChange('maxLiveTvRooms', () => { fired++; });
    s.set('maxLiveTvRooms', 5);
    assert.equal(fired, 1);
    assert.equal(s.get('maxLiveTvRooms').value, 5);

    s.reset('maxLiveTvRooms');
    assert.equal(fired, 2);
    assert.equal(s.get('maxLiveTvRooms').value, 2);
    assert.equal(s.get('maxLiveTvRooms').source, 'default');
  });

  it('locks Live TV settings and reports Live TV disabled when MEDIA_SERVER is not plex', () => {
    process.env.MEDIA_SERVER = 'jellyfin';
    process.env.ROOM_TYPE_LIVETV = 'true';
    const s = loadSettingsFresh();

    const livetv = s.get('roomLivetv');
    assert.equal(livetv.plexOnly, true);
    assert.equal(livetv.unavailable, true);
    assert.equal(livetv.locked, true);
    assert.equal(livetv.value, false);

    const maxRooms = s.get('maxLiveTvRooms');
    assert.equal(maxRooms.plexOnly, true);
    assert.equal(maxRooms.unavailable, true);
    assert.equal(maxRooms.locked, true);

    assert.throws(
      () => s.set('roomLivetv', true),
      err => err.status === 409 && /only supported with Plex/i.test(err.message),
    );
    assert.throws(
      () => s.set('maxLiveTvRooms', 4),
      err => err.status === 409 && /only supported with Plex/i.test(err.message),
    );

    // Server connection group shows only the active provider's URL/key fields
    const serverIds = s.list().find(g => g.id === 'server').settings.map(x => x.id);
    assert.equal(serverIds.includes('jellyfinUrl'), true);
    assert.equal(serverIds.includes('jellyfinKey'), true);
    assert.equal(serverIds.includes('plexUrl'), false);
    assert.equal(serverIds.includes('embyUrl'), false);
  });
});
