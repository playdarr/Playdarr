'use strict';

// Emby media server provider.
// Enable with MEDIA_SERVER=emby, EMBY_URL=http://host.docker.internal:8096, and EMBY_API_KEY=<key>.
// Uses the Emby auth scheme, enforces strict MediaSourceId resolution via PlaybackInfo, and
// explicitly tears down active FFmpeg encodings on stop via DELETE /Videos/ActiveEncodings.

const { createEmbyBase } = require('./emby-base');

const emby = createEmbyBase({
  type: 'emby',
  name: 'Emby',
  urlEnv: 'EMBY_URL',
  apiKeyEnv: 'EMBY_API_KEY',
  userIdEnv: 'EMBY_USER_ID',
  authScheme: 'Emby',
  supportsQuickConnect: false,
  strictMediaSource: true,
});

module.exports = emby;
