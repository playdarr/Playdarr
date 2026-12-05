'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const sharp = require('sharp');

const EMOJIS_PATH = require.resolve('../src/emojis');

function loadEmojisFresh() {
  delete require.cache[EMOJIS_PATH];
  return require('../src/emojis');
}

describe('emojis', () => {
  let tmpDir;
  let savedDataPath;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'playdarr-emojis-'));
    savedDataPath = process.env.DATA_PATH;
    process.env.DATA_PATH = tmpDir;
  });

  afterEach(() => {
    delete require.cache[EMOJIS_PATH];
    if (savedDataPath === undefined) delete process.env.DATA_PATH;
    else process.env.DATA_PATH = savedDataPath;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('adds, persists, toggles, and deletes Unicode custom emojis', () => {
    const e1 = loadEmojisFresh();
    assert.equal(e1.isReaction('👍'), true);
    assert.equal(e1.isReaction(':fire:'), false);

    const added = e1.addUnicode({ name: ':Fire:', char: '🔥', reaction: true, createdBy: 'Admin' });
    assert.equal(added.name, 'fire');
    assert.equal(added.token, ':fire:');
    assert.equal(added.kind, 'unicode');
    assert.equal(e1.isReaction(':fire:'), true);

    // Reload from emojis.json
    const e2 = loadEmojisFresh();
    assert.equal(e2.publicList().custom.length, 1);
    assert.equal(e2.isReaction(':fire:'), true);

    // Toggle off reaction bar (still exists for chat, no longer accepted as reaction)
    const updated = e2.update(added.id, { reaction: false });
    assert.equal(updated.reaction, false);
    assert.equal(e2.isReaction(':fire:'), false);
    assert.ok(e2.findByName('fire'));

    assert.ok(e2.remove(added.id));
    assert.equal(e2.publicList().custom.length, 0);
  });

  it('re-encodes uploaded images to 128px max WebP, serves them safely, and deletes files on remove', async () => {
    const e1 = loadEmojisFresh();
    const bigPng = await sharp({
      create: { width: 256, height: 256, channels: 4, background: { r: 240, g: 165, b: 0, alpha: 1 } },
    }).png().toBuffer();

    const added = await e1.addImage({ name: 'party_parrot', buffer: bigPng, reaction: true, createdBy: 'Admin' });
    assert.equal(added.kind, 'image');
    assert.equal(added.token, ':party_parrot:');
    assert.equal(added.url, `/api/emojis/${added.id}.webp`);
    assert.equal(e1.isReaction(':party_parrot:'), true);

    const stored = e1.filePath(`${added.id}.webp`);
    assert.ok(stored && fs.existsSync(stored));
    const meta = await sharp(fs.readFileSync(stored)).metadata();
    assert.equal(meta.format, 'webp');
    assert.ok(meta.width <= 128 && meta.height <= 128);

    // Path traversal / unknown IDs refused
    assert.equal(e1.filePath('../emojis.json'), null);
    assert.equal(e1.filePath('nonexistent'), null);

    // Survives reload
    const e2 = loadEmojisFresh();
    assert.equal(e2.publicList().custom.length, 1);
    assert.ok(e2.filePath(added.id));

    e2.remove(added.id);
    // Allow async unlink to settle
    await new Promise(r => setTimeout(r, 30));
    assert.equal(fs.existsSync(stored), false);
  });

  it('rejects invalid names, duplicates, built-in reactions, SVG, and non-images', async () => {
    const e = loadEmojisFresh();
    assert.throws(() => e.addUnicode({ name: 'a', char: '🔥' })); // too short
    assert.throws(() => e.addUnicode({ name: 'bad name!', char: '🔥' }));
    assert.throws(() => e.addUnicode({ name: 'thumbs', char: '👍' })); // built-in
    assert.throws(() => e.addUnicode({ name: 'xss', char: '<img>' }));

    e.addUnicode({ name: 'popcorn', char: '🍿' });
    assert.throws(() => e.addUnicode({ name: 'popcorn', char: '🔥' })); // duplicate name
    assert.throws(() => e.addUnicode({ name: 'corn', char: '🍿' })); // duplicate char

    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    await assert.rejects(() => e.addImage({ name: 'evil_svg', buffer: svg }));
    await assert.rejects(() => e.addImage({ name: 'not_img', buffer: Buffer.from('hello world') }));
  });
});
