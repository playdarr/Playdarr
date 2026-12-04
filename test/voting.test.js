'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const voting = require('../src/voting');

describe('voting', () => {
  const sample = [
    { ratingKey: '1', title: 'Alien', year: 1979, summary: 'In space…', minutes: 117, thumb: '/t/1', rating: 8.5, contentRating: 'R', genres: ['Sci-Fi', 'Horror'], partId: 'p1' },
    { ratingKey: '2', title: 'Paddington', year: 2014, summary: 'Marmalade.', minutes: 95, thumb: '/t/2', rating: 7.3, contentRating: 'PG', genres: ['Family', 'Comedy'], partId: 'p2' },
    { ratingKey: '3', title: 'Dune', year: 2021, summary: 'Sand.', minutes: 155, thumb: '/t/3', rating: 8.0, contentRating: 'PG-13', genres: ['Sci-Fi', 'Adventure'], partId: 'p3' },
  ];

  it('normalizes filters and matches candidates accurately', () => {
    const f = voting.cleanFilters({
      genres: ['Sci-Fi'],
      maxMinutes: '130',
      minRating: '8',
      count: '999', // out of range -> default 10
    });
    assert.deepEqual(f.genres, ['Sci-Fi']);
    assert.equal(f.maxMinutes, 130);
    assert.equal(f.minRating, 8);
    assert.equal(f.count, 10);

    const hits = sample.filter(m => voting.matches(m, f));
    assert.deepEqual(hits.map(m => m.title), ['Alien']);
  });

  it('never leaks partId or other users’ votes in publicState', () => {
    const vote = voting.create(sample, voting.cleanFilters({}), sample.length);
    voting.cast(vote, 'u1', 'Alice', '1', true);
    voting.cast(vote, 'u2', 'Bob', '2', true);

    const stateForU1 = voting.publicState(vote, 'u1');
    assert.deepEqual(stateForU1.mine, ['1']);
    for (const c of stateForU1.candidates) {
      assert.equal('partId' in c, false);
    }
  });

  it('tracks progress, breaks ties by fewest no votes, and detects unanimity', () => {
    const vote = voting.create(sample.slice(0, 2), voting.cleanFilters({}), 2);
    assert.equal(voting.cast(vote, 'u1', 'Alice', '1', true), true);
    assert.equal(voting.cast(vote, 'u1', 'Alice', '999', true), false); // invalid key
    assert.equal(voting.cast(vote, 'u1', 'Alice', '2', false), true);

    assert.deepEqual(voting.progress(vote, ['u1', 'u2']), { done: 1, total: 2 });

    voting.cast(vote, 'u2', 'Bob', '1', true);
    voting.cast(vote, 'u2', 'Bob', '2', true);
    assert.deepEqual(voting.progress(vote, ['u1', 'u2']), { done: 2, total: 2 });

    const res = voting.finalize(vote);
    assert.equal(res.winner, '1');
    assert.equal(res.unanimous, true);
    assert.equal(res.voters, 2);
    assert.deepEqual(res.ranking[0].yesNames, ['Alice', 'Bob']);
    assert.equal(voting.cast(vote, 'u1', 'Alice', '1', false), false); // closed
  });

  it('returns null winner when nobody likes any movie', () => {
    const vote = voting.create(sample.slice(0, 2), voting.cleanFilters({}), 2);
    voting.cast(vote, 'u1', 'Alice', '1', false);
    voting.cast(vote, 'u1', 'Alice', '2', false);
    const res = voting.finalize(vote);
    assert.equal(res.winner, null);
    assert.equal(res.unanimous, false);
  });
});
