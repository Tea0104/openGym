// The review window starts at the last review (stored as epoch ms by lib/coach.js), but always
// keeps enough sessions to judge a trend. Before, the ms timestamp was sliced into "1761…" and
// never matched a date, so every review read the whole 12 weeks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build, reviewCutoff, reviewWindow, sinceDay, MAX_SESSIONS, MIN_REVIEW_SESSIONS } from '../coach/core/payload.js';
import { monthlyTrainingSummaries } from '../coach/core/context.js';

const dayAgo = n => { const d = new Date(); d.setDate(d.getDate() - n); return d.toISOString().slice(0, 10); };
const S = { workouts: Array.from({ length: 40 }, (_, i) => ({ d: dayAgo(80 - i * 2) })) };

test('sinceDay reads epoch ms, digit strings and ISO strings', () => {
  const t = Date.UTC(2026, 9, 20, 12);
  assert.equal(sinceDay(t), '2026-10-20');
  assert.equal(sinceDay(String(t)), '2026-10-20');
  assert.equal(sinceDay('2026-10-20T08:00:00Z'), '2026-10-20');
  assert.equal(sinceDay(null), null);
  assert.equal(sinceDay('nonsense'), null);
});

test('a review long after the last one reads from it on', () => {
  const at = Date.now() - 40 * 864e5;
  const w = reviewWindow(S, at);
  assert.ok(w.length >= MIN_REVIEW_SESSIONS);
  assert.ok(w.every(x => x.d >= dayAgo(40)));
});

test('a review right after the last one still gets enough sessions', () => {
  const w = reviewWindow(S, Date.now() - 864e5);
  assert.equal(w.length, MIN_REVIEW_SESSIONS);
});

test('no last review: the whole window, as before', () => {
  assert.equal(reviewWindow(S, null).length, S.workouts.length);
});

test('monthly history and recent reviews share the job clock, independent of session limits or last review', () => {
  const now = Date.UTC(2026, 2, 26);
  const cutoff = reviewCutoff(now);
  assert.equal(cutoff, '2026-01-01');
  const earlier = { d: '2025-12-31', entries: [], note: 'private log' };
  const boundary = { d: cutoff, entries: [] };
  const state = { workouts: [earlier, boundary] };
  const review = build(state, { kind: 'review', handle: 'test', now });
  assert.deepEqual(review.window.workouts.map(w => w.d), [cutoff]);
  state.workouts.push(...Array.from({ length: MAX_SESSIONS + 1 }, () => ({ d: '2026-03-25', entries: [] })));
  assert.equal(reviewWindow(state, '2026-03-25', now).length, MAX_SESSIONS);
  assert.deepEqual(monthlyTrainingSummaries(state.workouts, cutoff),
    [{ month: '2025-12', sessions: 1, trainingDays: 1, workSets: 0 }]);
});

test('monthly history counts training days and completed work sets from unordered legacy logs', () => {
  const sets = [{ done: true }, { phase: 'warm-up', done: true }, { warmup: true, done: true },
    { done: false }, { sides: { L: { done: true }, R: { done: true } } }, null];
  const workouts = [{ d: '2026-01-02' }, { d: '2025-12-31', entries: [{ sets }] },
    { d: '2025-12-31T23:50:00-05:00' }, { d: '2025-12-30' }, { d: '2025-02-30' },
    { d: '2025-01-01bogus' }, null, { d: '2026-01-04' }];
  assert.deepEqual(monthlyTrainingSummaries(workouts, '2026-01-04'), [
    { month: '2025-12', sessions: 3, trainingDays: 2, workSets: 3 },
    { month: '2026-01', sessions: 1, trainingDays: 1, workSets: 0 }
  ]);
  assert.deepEqual(monthlyTrainingSummaries([], '2026-01-04'), []);
});

test('local midnight and daylight saving determine the 84-day calendar boundary', () => {
  assert.equal(reviewCutoff(Date.parse('2026-12-04T00:30:00+08:00'), 'Asia/Singapore'), '2026-09-11');
  assert.equal(reviewCutoff(Date.parse('2026-03-10T00:30:00-04:00'), 'America/New_York'), '2025-12-16');
  assert.equal(reviewCutoff(Date.parse('2026-12-03T23:30:00-08:00'), 'America/Los_Angeles'), '2026-09-10');
});

test('the archive and all detail paths agree on legacy dates and the local cutoff', () => {
  const timeZone = 'Asia/Singapore';
  const now = Date.parse('2026-12-04T00:30:00+08:00');
  const previous = { id: 'old', d: 'invalid', start: String(Date.parse('2026-09-10T21:00:00+08:00')),
    name: 'Routine', note: 'private-old-note', entries: [{ id: '0001', sets: [
      { done: false, sides: { L: { done: true }, R: { done: true } } },
      { done: true, sides: { L: { done: false }, R: { done: true } } },
      { done: true, warmup: true }, { done: false }, { done: true }
    ] }] };
  const current = { id: 'new', start: Date.parse('2026-09-11T00:15:00+08:00'), name: 'Routine', entries: [] };
  const state = { workouts: [current, previous], routines: [], coach: {} };
  const months = monthlyTrainingSummaries(state.workouts, reviewCutoff(now, timeZone), timeZone);
  assert.deepEqual(months, [{ month: '2026-09', sessions: 1, trainingDays: 1, workSets: 4 }]);
  const opts = { now, timeZone, handle: 'test', monthlySummaries: months };
  for (const kind of ['create', 'ask', 'review', 'adapt', 'debrief']) {
    const p = build(state, { ...opts, kind, workoutId: 'new' });
    assert.equal(p.meta.today, '2026-12-04');
    assert.deepEqual(p.monthlySummaries, months);
    assert.ok(!JSON.stringify(p).includes('private-old-note'), kind);
    if (p.window) assert.deepEqual(p.window.workouts.map(w => w.d), ['2026-09-11']);
    if (kind === 'debrief') {
      assert.deepEqual(p.previous, []);
      assert.equal(p.session.d, '2026-09-11');
    }
  }
  assert.equal(build(state, { ...opts, kind: 'debrief', workoutId: 'old' }).session, null);
  assert.deepEqual(build({ ...state, workouts: [previous] }, { ...opts, kind: 'ask' }).window.workouts, []);
});
