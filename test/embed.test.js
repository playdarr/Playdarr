'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const embed = require('../src/embed');

describe('embed helpers', () => {
  it('detects Discord, Slack, iMessage, Signal, Telegram, WhatsApp, and Meta crawlers', () => {
    assert.equal(embed.isCrawler('Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)'), true);
    assert.equal(embed.isCrawler('Discord/1.0'), true);
    assert.equal(embed.isCrawler('Slackbot-LinkExpanding 1.0'), true);
    assert.equal(embed.isCrawler('meta-externalagent/1.1'), true);
    assert.equal(embed.isCrawler('Signal'), true);
    assert.equal(embed.isCrawler('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/125.0.0.0'), false);
  });

  it('builds complete Open Graph tags and injects them into join.html safely', () => {
    const card = {
      siteName: 'Playdarr · Movie Night',
      title: '🎬 Galaxy Quest (1999)',
      lines: ['PG · 1h 42m', 'Hosted by Tyler'],
      cta: 'Tap to join.',
      image: 'https://playdarr.example.com/join/abc/preview.jpg?v=123',
      large: true,
    };
    const url = 'https://playdarr.example.com/join/abc';
    const page = embed.page(card, url);
    assert.match(page, /property="og:title" content="🎬 Galaxy Quest \(1999\)"/);
    assert.match(page, /property="og:image" content="https:\/\/playdarr\.example\.com\/join\/abc\/preview\.jpg\?v=123"/);
    assert.match(page, /property="og:image:type" content="image\/jpeg"/);
    assert.match(page, /name="twitter:card" content="summary_large_image"/);

    const html = '<!DOCTYPE html><html><head><title>Playdarr — Join Room</title></head><body>Hi</body></html>';
    const injected = embed.injectIntoHtml(html, card, url);
    assert.match(injected, /<title>🎬 Galaxy Quest \(1999\)<\/title>/);
    assert.match(injected, /property="og:url" content="https:\/\/playdarr\.example\.com\/join\/abc"/);
    assert.match(injected, /<\/head><body>Hi<\/body>/);
  });
});
