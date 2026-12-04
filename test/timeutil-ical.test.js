'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { addLocalDays, localParts } = require('../src/timeutil');
const { buildIcs } = require('../src/ical');

describe('timeutil & ical', () => {
  it('keeps local wall-clock time across US spring-forward DST', () => {
    // 2026-03-07 20:00 America/New_York (EST, UTC-5) -> 2026-03-08 01:00Z
    // DST springs forward on 2026-03-08; +7 days should still be 20:00 local (EDT, UTC-4 -> 2026-03-15 00:00Z)
    const before = new Date('2026-03-08T01:00:00.000Z');
    const after = addLocalDays(before, 7, 'America/New_York');
    const parts = localParts(after, 'America/New_York');
    assert.equal(parts.y, 2026);
    assert.equal(parts.mo, 3);
    assert.equal(parts.d, 14);
    assert.equal(parts.h, 20);
    assert.equal(parts.mi, 0);
    assert.equal(after.toISOString(), '2026-03-15T00:00:00.000Z');
  });

  it('keeps local wall-clock time across US fall-back DST', () => {
    // 2026-10-31 20:00 America/New_York (EDT, UTC-4) -> 2026-11-01 00:00Z
    // DST falls back on 2026-11-01; +7 days should still be 20:00 local (EST, UTC-5 -> 2026-11-08 01:00Z)
    const before = new Date('2026-11-01T00:00:00.000Z');
    const after = addLocalDays(before, 7, 'America/New_York');
    const parts = localParts(after, 'America/New_York');
    assert.equal(parts.h, 20);
    assert.equal(parts.mi, 0);
    assert.equal(after.toISOString(), '2026-11-08T01:00:00.000Z');
  });

  it('builds valid .ics files for one-off and recurring watch nights', () => {
    process.env.APP_URL = 'https://watch.example.com';
    const oneOff = buildIcs({
      id: 'sched-1',
      inviteToken: 'tok-1',
      name: 'Friday, Horror; Night',
      scheduledFor: '2026-05-01T23:00:00.000Z',
      timezone: 'America/New_York',
      recurrence: null,
      movieTitle: 'Alien',
    });
    assert.match(oneOff, /DTSTART:20260501T230000Z/);
    assert.doesNotMatch(oneOff, /RRULE:/);
    assert.match(oneOff, /SUMMARY:🍿 Friday\\, Horror\\; Night/);

    const weekly = buildIcs({
      id: 'sched-2',
      inviteToken: 'tok-2',
      name: 'Weekly Sci-Fi',
      scheduledFor: '2026-05-01T23:00:00.000Z',
      timezone: 'America/New_York',
      recurrence: 'biweekly',
    });
    assert.match(weekly, /DTSTART;TZID=America\/New_York:20260501T190000/);
    assert.match(weekly, /RRULE:FREQ=WEEKLY;INTERVAL=2/);
  });
});
