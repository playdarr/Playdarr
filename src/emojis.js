'use strict';

// Server-level custom emojis and reactions, managed by the server owner in /admin.
//
// Two kinds are supported:
//   - image:   PNG/JPEG/WebP/GIF decoded and re-encoded via sharp into a 128x128 WebP under
//              DATA_PATH/emojis/<id>.webp (animated GIF/WebP preserved, EXIF stripped, never SVG).
//   - unicode: a Unicode emoji (e.g. 🔥, 💀, 🍿) given a shortcode name like :fire:.
//
// Metadata lives in DATA_PATH/emojis.json (atomic writes). Every custom emoji can be typed inline in chat
// as :name:, and any with `reaction: true` also appears in the video reaction bar and chat reaction picker.

const fs     = require('fs');
const path   = require('path');
const crypto = require('crypto');
const sharp  = require('sharp');
const { writeJsonAtomic } = require('./jsonStore');

sharp.cache(false);

const DEFAULT_REACTIONS = ['👍', '❤️', '😂', '😱', '😮', '👏'];
const MAX_EMOJIS        = 60;
const MAX_BYTES         = 2 * 1024 * 1024;  // 2 MB upload limit for custom emojis
const MAX_SIDE          = 128;              // crisp at 2x retina for 24-64px emoji display
const MAX_PIXELS        = 50 * 1000 * 1000; // refuse decompression bombs
const FORMATS           = new Set(['jpeg', 'png', 'webp', 'gif']);
const NAME_RE           = /^[a-z0-9][a-z0-9_-]{1,23}$/;
const ID_RE             = /^[a-f0-9]{16}$/;
const TOKEN_RE          = /^:([a-z0-9][a-z0-9_-]{1,23}):$/;

const dataPath = process.env.DATA_PATH || '/data';
const FILE     = path.join(dataPath, 'emojis.json');
const IMG_DIR  = path.resolve(dataPath, 'emojis');

const items = new Map(); // id -> emoji record

function friendly(msg, status = 400) {
  const e = new Error(msg);
  e.userMessage = msg;
  e.status = status;
  return e;
}

function imgPath(id) {
  return path.join(IMG_DIR, `${id}.webp`);
}

function persist() {
  try {
    writeJsonAtomic(FILE, Array.from(items.values()));
  } catch (err) {
    console.error('[Emojis] Failed to write emojis.json:', err.message);
  }
}

function load() {
  try {
    if (!fs.existsSync(FILE)) return;
    const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (!Array.isArray(raw)) return;
    for (const item of raw) {
      if (!item || !ID_RE.test(item.id) || !NAME_RE.test(item.name)) continue;
      if (item.kind === 'image') {
        if (!fs.existsSync(imgPath(item.id))) continue;
        items.set(item.id, {
          id: item.id, name: item.name, kind: 'image', reaction: item.reaction !== false,
          createdAt: item.createdAt || new Date().toISOString(), createdBy: item.createdBy || null,
        });
      } else if (item.kind === 'unicode' && typeof item.char === 'string' && item.char.trim()) {
        items.set(item.id, {
          id: item.id, name: item.name, kind: 'unicode', char: item.char.trim().slice(0, 16),
          reaction: item.reaction !== false,
          createdAt: item.createdAt || new Date().toISOString(), createdBy: item.createdBy || null,
        });
      }
    }
    if (items.size) console.log(`[Emojis] Loaded ${items.size} custom emoji(s)`);
  } catch (err) {
    console.error('[Emojis] Failed to read emojis.json:', err.message);
  }
}
load();

function normalizeName(raw) {
  const name = String(raw || '').trim().replace(/^:+|:+$/g, '').toLowerCase();
  if (!NAME_RE.test(name)) {
    throw friendly('Name must be 2–24 lowercase letters, numbers, underscores or hyphens (starting with a letter or number).');
  }
  for (const existing of items.values()) {
    if (existing.name === name) throw friendly(`An emoji named :${name}: already exists.`, 409);
  }
  return name;
}

function assertCapacity() {
  if (items.size >= MAX_EMOJIS) {
    throw friendly(`You can have at most ${MAX_EMOJIS} custom emojis.`, 400);
  }
}

function publicItem(e) {
  return {
    id: e.id,
    name: e.name,
    token: `:${e.name}:`,
    kind: e.kind,
    char: e.kind === 'unicode' ? e.char : null,
    url: e.kind === 'image' ? `/api/emojis/${e.id}.webp` : null,
    reaction: !!e.reaction,
    createdAt: e.createdAt,
    createdBy: e.createdBy || null,
  };
}

/** Everything clients need to render built-in + custom emojis and reaction bars. */
function publicList() {
  return {
    defaults: DEFAULT_REACTIONS.slice(),
    custom: Array.from(items.values()).map(publicItem),
    max: MAX_EMOJIS,
  };
}

function findByName(name) {
  const key = String(name || '').toLowerCase();
  for (const e of items.values()) if (e.name === key) return e;
  return null;
}

function findByToken(token) {
  const m = TOKEN_RE.exec(String(token || ''));
  return m ? findByName(m[1]) : null;
}

/** True if `token` is allowed as a video or chat reaction (built-in or an enabled custom reaction). */
function isReaction(token) {
  if (typeof token !== 'string') return false;
  if (DEFAULT_REACTIONS.includes(token)) return true;
  const custom = findByToken(token);
  return !!(custom && custom.reaction);
}

/** Add a Unicode emoji (e.g. 🔥) with a shortcode name. */
function addUnicode({ name, char, reaction = true, createdBy = null }) {
  assertCapacity();
  const cleanName = normalizeName(name);
  const cleanChar = String(char || '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!cleanChar || cleanChar.length > 16 || /[<>&"':\s]/.test(cleanChar)) {
    throw friendly('Enter a single emoji character (no spaces or HTML symbols).');
  }
  if (DEFAULT_REACTIONS.includes(cleanChar)) {
    throw friendly(`${cleanChar} is already one of the built-in reactions.`);
  }
  for (const existing of items.values()) {
    if (existing.kind === 'unicode' && existing.char === cleanChar) {
      throw friendly(`${cleanChar} is already added as :${existing.name}:.`, 409);
    }
  }
  const id = crypto.randomBytes(8).toString('hex');
  const rec = {
    id, name: cleanName, kind: 'unicode', char: cleanChar, reaction: !!reaction,
    createdAt: new Date().toISOString(), createdBy,
  };
  items.set(id, rec);
  persist();
  return publicItem(rec);
}

/** Validate, resize, and store a custom image emoji (PNG/JPEG/WebP/GIF -> 128x128 WebP). */
async function addImage({ name, buffer, reaction = true, createdBy = null }) {
  assertCapacity();
  const cleanName = normalizeName(name);
  if (!buffer?.length) throw friendly('Choose an image file to upload.');
  if (buffer.length > MAX_BYTES) throw friendly('Emoji images must be 2 MB or smaller.');

  let meta;
  try { meta = await sharp(buffer, { limitInputPixels: MAX_PIXELS }).metadata(); }
  catch { throw friendly('That file isn’t a supported image (use PNG, JPEG, WebP or GIF).'); }
  if (!FORMATS.has(meta.format)) throw friendly('Use a PNG, JPEG, WebP or GIF image.');

  const animated = (meta.pages || 1) > 1 && (meta.format === 'gif' || meta.format === 'webp');
  let out;
  try {
    out = await sharp(buffer, { limitInputPixels: MAX_PIXELS, animated })
      .rotate()
      .resize({ width: MAX_SIDE, height: MAX_SIDE, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 86, effort: 4 })
      .toBuffer();
  } catch {
    throw friendly('That image could not be processed.');
  }

  const id = crypto.randomBytes(8).toString('hex');
  await fs.promises.mkdir(IMG_DIR, { recursive: true });
  await fs.promises.writeFile(imgPath(id), out);

  const rec = {
    id, name: cleanName, kind: 'image', reaction: !!reaction,
    createdAt: new Date().toISOString(), createdBy,
  };
  items.set(id, rec);
  persist();
  return publicItem(rec);
}

/** Update whether a custom emoji is shown in the reaction bar. */
function update(id, { reaction } = {}) {
  const rec = items.get(id);
  if (!rec) return null;
  if (typeof reaction === 'boolean') rec.reaction = reaction;
  persist();
  return publicItem(rec);
}

/** Delete a custom emoji (and its WebP file, if any). */
function remove(id) {
  const rec = items.get(id);
  if (!rec) return null;
  items.delete(id);
  persist();
  if (rec.kind === 'image') fs.promises.unlink(imgPath(id)).catch(() => {});
  return rec;
}

/** Absolute path to a custom emoji WebP file, or null. */
function filePath(rawId) {
  const id = String(rawId || '').replace(/\.webp$/, '');
  if (!ID_RE.test(id)) return null;
  const rec = items.get(id);
  if (!rec || rec.kind !== 'image') return null;
  const p = imgPath(id);
  return fs.existsSync(p) ? p : null;
}

module.exports = {
  DEFAULT_REACTIONS, MAX_EMOJIS, MAX_BYTES,
  publicList, findByName, findByToken, isReaction,
  addUnicode, addImage, update, remove, filePath,
};
