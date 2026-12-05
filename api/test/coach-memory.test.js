import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { setImmediate as turn } from 'node:timers/promises';
import { boundPort, tempData, writeState, sampleState } from './helpers.mjs';
import { BASE_CONSENT_VERSION, MEMORY_CONSENT_VERSION } from '../coach/core/categories.js';

const dir = tempData();
const cfg = await import('../coach/config.js');
const jobs = await import('../coach/jobs.js');
const store = await import('../coach/memory-store.js');
const { coachRoutes } = await import('../coach/routes.js');
const { adapterFor } = await import('../coach/adapters/index.js');
const routes = coachRoutes({
  readSession: req => req.user ? { id: req.user } : null,
  readBody: async req => req.body,
  json: (res, status, body) => Object.assign(res, { status, body })
});
const base = '/api/coach/memory';
const entry = { category: 'preference', text: 'Likes cable rows.', evidence: ['2026-11-06'] };
const docPath = uid => path.join(dir, 'coach', uid + '-memory.json');
cfg.save({ enabled: true, provider: 'compatible', providerOptions: { compatible: { baseUrl: 'http://localhost:1234' } } });
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

async function api(user, method, path, body) {
  const res = {};
  await routes[method + ' ' + path.split('?')[0]]({ user, url: path, body }, res);
  return res;
}

test('authenticated CRUD, filters and counts round trip to a separate file', async () => {
  const uid = 'alice';
  for (const [method, suffix] of [['GET',''], ['POST',''], ['POST','/update'], ['POST','/confirm'], ['POST','/delete']]) {
    assert.equal((await api(null, method, base + suffix)).status, 401);
  }
  assert.deepEqual((await api(uid, 'GET', base)).body, { items: [], counts: { total: 0, pending: 0, confirmed: 0 } });
  const made = await api(uid, 'POST', base, { ...entry, uid: 'bob', status: 'pending', createdAt: 1, id: 'fake' });
  assert.equal(made.status, 201);
  const { id, source, status, createdAt } = made.body.item;
  assert.match(id, /^mem_[a-f0-9]{12}$/);
  assert.equal(source, 'manual');
  assert.equal(status, 'confirmed');
  assert.ok(createdAt > 1);
  assert.equal((await api('bob', 'POST', base + '/delete', { id })).status, 404);
  assert.deepEqual((await api('bob', 'GET', base)).body.items, []);
  assert.equal((await api(uid, 'GET', base + '?status=pending')).body.counts.total, 1);
  assert.equal((await api(uid, 'GET', base + '?status=nope')).status, 400);
  const updated = await api(uid, 'POST', base + '/update', { id, text: 'Likes rows and pull-ups.', evidence: [], status: 'pending' });
  assert.equal(updated.body.item.status, 'confirmed');
  assert.equal(updated.body.item.createdAt, createdAt);
  assert.deepEqual(JSON.parse(fs.readFileSync(docPath(uid))).items, [updated.body.item]);
  assert.equal(fs.existsSync(path.join(dir, 'state-' + uid + '.json')), false);
  assert.deepEqual((await api(uid, 'POST', base + '/delete', { id })).body,
    { ok: true, deletedId: id, counts: { total: 0, pending: 0, confirmed: 0 } });
  assert.equal((await api(uid, 'POST', base + '/delete', { id })).body.code, 'not_found');
  cfg.save({ enabled: false });
  try { assert.equal((await api(uid, 'GET', base)).status, 503); }
  finally { cfg.save({ enabled: true }); }
});

test('invalid inputs and private details are rejected before writing', async () => {
  const user = 'bad-input';
  for (const body of [null, [], {}, { ...entry, category: 'unknown' }, { ...entry, text: ' ' },
    { ...entry, text: 'x'.repeat(201) }, { ...entry, evidence: ['2026-02-30'] },
    { ...entry, evidence: null }, { ...entry, evidence: Array(11).fill('2026-01-01') },
    { ...entry, text: '训练者的学号为 SAMPLE-95' }, { ...entry, text: 'I was diagnosed with a condition.' },
    { ...entry, text: 'Reach me at user@example.invalid' }]) {
    const result = await api(user, 'POST', base, body);
    assert.equal(result.status, 400);
    assert.equal(result.body.code, 'invalid');
  }
  assert.equal(fs.existsSync(docPath(user)), false);
  for (const body of [{}, { ids: [] }, { id: 'bad' }, { id: 'x', ids: ['y'] }]) {
    assert.equal((await api(user, 'POST', base + '/confirm', body)).status, 400);
  }
  assert.equal((await api(user, 'POST', base + '/update', { id: 'x', status: 'confirmed' })).status, 400);
});

test('conditional writes protect the version actually shown, even within one millisecond', async t => {
  const uid = 'guarded-writes';
  t.mock.method(Date, 'now', () => 123456);
  store.storeCandidates(uid, 'review', [entry], []);
  const [original] = store.listMemory(uid).items;
  const guard = { id: original.id, expectedUpdatedAt: original.updatedAt };
  const newer = (await api(uid, 'POST', base + '/update', { ...guard, text: 'Updated elsewhere' })).body.item;
  assert.ok(newer.updatedAt > original.updatedAt);
  for (const [operation, body] of [['update', { ...guard, text: 'Stale edit' }], ['confirm', guard], ['delete', guard]]) {
    const reply = await api(uid, 'POST', base + '/' + operation, body);
    assert.equal(reply.status, 409);
    assert.equal(reply.body.code, 'conflict');
    assert.deepEqual(store.listMemory(uid).items, [newer]);
  }
  assert.equal((await api(uid, 'POST', base + '/confirm', { id: original.id, expectedUpdatedAt: newer.updatedAt })).status, 200);
});

test('a manual create key survives retries, stays scoped to its owner, and cannot revive a removed entry', async () => {
  const uid = 'retry-create', requestId = 'ab'.repeat(16);
  const fields = { ...entry, requestId };
  const create = () => api(uid, 'POST', base, fields);
  const [one, two] = await Promise.all([create(), create()]);
  assert.equal(one.body.item.id, two.body.item.id);
  assert.equal(store.listMemory(uid).counts.total, 1);
  assert.equal((await api(uid, 'POST', base, { ...fields, text: 'Different draft' })).status, 409);
  assert.notEqual((await api('other-owner', 'POST', base, fields)).body.item.id, one.body.item.id);
  await api(uid, 'POST', base + '/delete', { id: one.body.item.id });
  assert.equal((await create()).status, 404);
  assert.equal(store.listMemory(uid).counts.total, 0);
  assert.ok(!fs.readFileSync(docPath(uid), 'utf8').includes(entry.text));
});

test('HTTP memory operations respect ownership and survive client sync and server restart', async t => {
  async function launch() {
    const child = spawn(process.execPath, ['server.js'], {
      cwd: new URL('../', import.meta.url), stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PORT: '0', ORIGIN: 'http://localhost:8080', RP_ID: 'localhost', PASSWORD_LOGIN: '1', INVITE_ONLY: '' }
    });
    const ended = once(child, 'exit');
    const stop = async () => { if (!child.killed) child.kill(); await ended; };
    t.after(stop);
    return { port: await boundPort(child), stop };
  }
  let server = await launch();
  async function request(cookie, method, route, body) {
    return fetch('http://127.0.0.1:' + server.port + route, {
      method, headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin', Cookie: cookie },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
  }
  async function register(name) {
    const res = await request('', 'POST', '/api/register/password', { name, password: randomBytes(20).toString('hex') });
    assert.equal(res.status, 200);
    return { id: (await res.json()).user.id, cookie: res.headers.getSetCookie()[0].split(';')[0] };
  }
  assert.equal((await request('', 'GET', base)).status, 401);
  const owner = await register('Memory Tester');
  const other = await register('Second Tester');
  for (const raw of ['null', '[]', '{']) {
    const invalid = await fetch('http://127.0.0.1:' + server.port + base, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin', Cookie: owner.cookie }, body: raw
    });
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).code, 'invalid');
  }
  const added = await request(owner.cookie, 'POST', base, entry);
  assert.equal(added.status, 201);
  const { item } = await added.json();
  const otherItem = await (await request(other.cookie, 'POST', base, entry)).json();
  store.storeCandidates(owner.id, 'review', [{ ...entry, text: 'Likes ring rows.' }], []);
  const [pending] = (await (await request(owner.cookie, 'GET', base + '?status=pending')).json()).items;
  for (const [action, body] of [['update', { id: pending.id, text: 'Changed.' }], ['confirm', { id: pending.id }], ['delete', { id: pending.id }]]) {
    assert.equal((await request(other.cookie, 'POST', base + '/' + action, body)).status, 404);
  }
  const mixed = await request(owner.cookie, 'POST', base + '/confirm', { ids: [pending.id, otherItem.item.id] });
  assert.equal(mixed.status, 404);
  assert.deepEqual((await (await request(owner.cookie, 'GET', base + '?status=pending')).json()).items, [pending]);
  const confirmed = await (await request(owner.cookie, 'POST', base + '/confirm', { id: pending.id })).json();
  assert.equal(confirmed.confirmed, 1);
  const edit = await request(owner.cookie, 'POST', base + '/update', { id: pending.id, text: 'Prefers ring rows.' });
  assert.equal(edit.status, 200);
  const edited = (await edit.json()).item;
  assert.equal((await request(owner.cookie, 'POST', base + '/delete', { id: item.id })).status, 200);
  assert.equal((await request(owner.cookie, 'PUT', '/api/data', { state: sampleState() })).status, 200);
  await server.stop();
  server = await launch();
  const readBack = await request(owner.cookie, 'GET', base + '?status=confirmed');
  assert.equal(readBack.status, 200);
  assert.deepEqual(await readBack.json(), { items: [edited], counts: { total: 1, confirmed: 1, pending: 0 } });
  assert.deepEqual((await (await request(other.cookie, 'GET', base)).json()).items, [otherItem.item]);
});

test('AI memories retain evidence across edits before and after confirmation', async () => {
  for (const source of ['review', 'debrief']) {
    const uid = 'edit-evidence-' + source;
    store.storeCandidates(uid, source, [entry], []);
    const [candidate] = store.listMemory(uid).items;
    const { id } = candidate;
    for (const status of ['pending', 'confirmed']) {
      if (status === 'confirmed') await api(uid, 'POST', base + '/confirm', { id });
      const before = store.listMemory(uid).items;
      const response = await api(uid, 'POST', base + '/update', { id, text: 'Changed.', source: 'manual', evidence: [] });
      assert.equal(response.status, 400);
      assert.equal(response.body.code, 'invalid');
      assert.deepEqual(store.listMemory(uid).items, before);
    }
    const updated = await api(uid, 'POST', base + '/update', { id, evidence: ['2026-11-13'] });
    assert.equal(updated.status, 200);
    assert.deepEqual(updated.body.item.evidence, ['2026-11-13']);
  }
});

test('confirmation is atomic and repeatable; edits do not confirm AI candidates', async () => {
  const uid = 'batch';
  store.storeCandidates(uid, 'debrief', [entry, { ...entry, text: 'Prefers neutral grips.' }], []);
  const { items } = (await api(uid, 'GET', base + '?status=pending')).body;
  const ids = items.map(i => i.id);
  assert.equal(ids.length, 2);
  const bad = await api(uid, 'POST', base + '/confirm', { ids: [ids[0], 'mem_00000000abcd'] });
  assert.equal(bad.status, 404);
  assert.equal(store.listMemory(uid).counts.confirmed, 0);
  const edit = await api(uid, 'POST', base + '/update', { id: ids[0], text: 'Likes light rows.', status: 'confirmed' });
  assert.equal(edit.body.item.status, 'pending');
  const first = await api(uid, 'POST', base + '/confirm', { ids: [...ids, ids[0]] });
  assert.deepEqual(first.body.counts, { total: 2, pending: 0, confirmed: 2 });
  assert.equal(first.body.confirmed, 2);
  assert.equal((await api(uid, 'POST', base + '/confirm', { id: ids[0] })).body.confirmed, 0);
  assert.equal((await api(uid, 'GET', base + '?status=confirmed')).body.items.length, 2);
});

test('a legacy pending memory with missing evidence can be repaired and then confirmed', async () => {
  const uid = 'legacy-evidence';
  store.storeCandidates(uid, 'review', [entry, { ...entry, text: 'Prefers neutral grips.' }], []);
  const archive = JSON.parse(fs.readFileSync(docPath(uid)));
  archive.items[1].evidence = [];
  fs.writeFileSync(docPath(uid), JSON.stringify(archive));
  const ids = archive.items.map(item => item.id);
  const rejected = await api(uid, 'POST', base + '/confirm', { ids });
  assert.equal(rejected.status, 400);
  assert.equal(rejected.body.code, 'invalid');
  assert.deepEqual(store.listMemory(uid).items, archive.items);
  assert.equal((await api(uid, 'POST', base + '/update', { id: ids[1], evidence: entry.evidence })).status, 200);
  assert.equal((await api(uid, 'POST', base + '/confirm', { ids })).body.confirmed, 2);
});

test('merge evidence without overwriting decisions, edited text or deleted records', () => {
  const uid = 'merge';
  const { item } = store.addMemory(uid, entry);
  const before = store.listMemory(uid).items;
  const equivalent = { ...entry, text: 'The lifter reports that likes cable rows.', evidence: ['2026-11-13'] };
  store.storeCandidates(uid, 'review', [equivalent, equivalent], before);
  const merged = store.listMemory(uid).items;
  assert.equal(merged.length, 1);
  assert.deepEqual(merged[0].evidence, ['2026-11-06', '2026-11-13']);
  assert.equal(merged[0].id, item.id);
  assert.equal(merged[0].status, 'confirmed');
  store.updateMemory(uid, { id: item.id, evidence: [] });
  store.storeCandidates(uid, 'review', [entry], merged);
  assert.deepEqual(store.listMemory(uid).items[0].evidence, []);
  store.updateMemory(uid, { id: item.id, text: 'No longer likes cable rows.' });
  store.storeCandidates(uid, 'review', [equivalent], before);
  assert.equal(store.listMemory(uid).items.length, 1);
  store.deleteMemory(uid, { id: item.id });
  store.storeCandidates(uid, 'debrief', [entry], before);
  assert.equal(store.listMemory(uid).items.length, 0);
});

test('overlapping wording merges, while new conditions remain pending', () => {
  const uid = 'conditions';
  store.addMemory(uid, { ...entry, text: '用户偏好哑铃划船。' });
  store.storeCandidates(uid, 'review', [
    { ...entry, text: '更喜欢哑铃划船', evidence: ['2026-11-13'] },
    { ...entry, text: '大重量时不喜欢哑铃划船。' }
  ], store.listMemory(uid).items);
  const { items, counts } = store.listMemory(uid);
  assert.deepEqual(counts, { total: 2, pending: 1, confirmed: 1 });
  assert.deepEqual(items[0].evidence, ['2026-11-06', '2026-11-13']);
  assert.equal(items[1].status, 'pending');
});

test('empty AI output does not create an archive and a damaged archive is never overwritten', () => {
  const uid = 'empty';
  store.storeCandidates(uid, 'review', [], []);
  assert.equal(fs.existsSync(docPath(uid)), false);
  fs.writeFileSync(docPath(uid), '{truncated');
  assert.throws(() => store.addMemory(uid, entry), SyntaxError);
  assert.equal(fs.readFileSync(docPath(uid), 'utf8'), '{truncated');
});

test('reviews and debriefs merge repeated observations across minor wording changes', () => {
  const uid = 'plateau-evidence';
  const first = { category: 'plateau', text: '卧推连续三次未达到目标次数。', evidence: ['2026-11-06'] };
  store.storeCandidates(uid, 'review', [first], []);
  const [original] = store.listMemory(uid).items;
  const again = { ...first, text: '卧推已连续三次未达到目标次数。', evidence: ['2026-11-13'] };
  store.storeCandidates(uid, 'debrief', [again], [original]);
  assert.deepEqual(store.listMemory(uid).counts, { total: 1, pending: 1, confirmed: 0 });
  store.confirmMemory(uid, { id: original.id });
  const latest = { ...first, text: '用户反馈：卧推，已经连续3次均没有达到目标次数。', evidence: ['2026-11-20'] };
  store.storeCandidates(uid, 'review', [latest], store.listMemory(uid).items);
  const [merged] = store.listMemory(uid).items;
  assert.equal(merged.id, original.id);
  assert.equal(merged.text, first.text);
  assert.equal(merged.status, 'confirmed');
  assert.deepEqual(merged.evidence, [...first.evidence, ...again.evidence, ...latest.evidence]);
  store.storeCandidates(uid, 'review', [latest], [merged]);
  assert.deepEqual(store.listMemory(uid).items, [merged]);
});

test('similar wording preserves load, side, frequency, conditions and negation', () => {
  const uid = 'distinct-observations';
  const text = '左手以12.5kg划船，已连续三次在最后一组感到不适。';
  const original = store.addMemory(uid, { category: 'injury', text }).item;
  const variants = [text.replace('左手', '右手'), text.replace('12.5kg', '15kg'),
    text.replace('三次', '两次'), text.replace('最后一组', '第一组'), text.replace('感到', '没有感到')];
  for (const variant of variants) {
    store.storeCandidates(uid, 'review', [{ category: 'injury', text: variant, evidence: entry.evidence }], store.listMemory(uid).items);
  }
  assert.deepEqual(store.listMemory(uid, 'confirmed').items, [original]);
  assert.deepEqual(store.listMemory(uid, 'pending').items.map(i => i.text), variants);
});

test('eviction prefers the oldest pending item and preserves monthly summaries', () => {
  const uid = 'limits';
  const kept = store.addMemory(uid, entry).item;
  const doc = JSON.parse(fs.readFileSync(docPath(uid)));
  doc.monthlySummaries = [{ month: '2025-12', sessions: 4 }];
  doc.items.push(...Array.from({ length: 99 }, (_, i) => ({ ...kept, id: 'mem_' + (i + 1).toString(16).padStart(12, '0'), status: 'pending', createdAt: i + 1 })));
  fs.writeFileSync(docPath(uid), JSON.stringify(doc));
  store.addMemory(uid, { ...entry, text: 'One more.' });
  const after = JSON.parse(fs.readFileSync(docPath(uid)));
  assert.equal(after.items.length, 100);
  assert.ok(after.items.some(i => i.id === kept.id));
  assert.ok(!after.items.some(i => i.id === doc.items[1].id));
  assert.deepEqual(after.monthlySummaries, doc.monthlySummaries);
  jobs.removeUser(uid);
  assert.equal(fs.existsSync(docPath(uid)), false);
});

function provider(t, respond) {
  const seen = [];
  t.mock.method(adapterFor('compatible'), 'invoke', async ({ prompt, signal }) => {
    const input = JSON.parse(/## Payload\n\n```json\n([^\n]+)\n```/.exec(prompt)[1]);
    seen.push(input);
    const answer = await respond(input, signal);
    return { code: 0, text: JSON.stringify(answer), stderr: '' };
  });
  return seen;
}
function setup(uid, version = MEMORY_CONSENT_VERSION) {
  const state = sampleState();
  state.coach.consent.version = version;
  writeState(dir, uid, state);
  return state.workouts[0].d;
}
async function until(condition) {
  const limit = Date.now() + 5000;
  while (!condition() && Date.now() < limit) await turn();
  assert.ok(condition(), 'expected state reached');
}

test('the next coach request reflects confirmed memory and edits for the signed-in profile', async t => {
  const owner = 'context-owner';
  const other = 'context-other';
  const forged = { ...entry, status: 'confirmed', text: 'Forged preference from client state.' };
  const state = sampleState({ longTermMemory: [forged] });
  state.coach.consent.version = MEMORY_CONSENT_VERSION;
  state.coach.memories = [forged];
  state.coach.profile.longTermMemory = [forged];
  writeState(dir, owner, state);
  setup(other);
  const otherEntry = { ...entry, text: 'Prefers morning sessions.' };
  assert.equal((await api(other, 'POST', base, otherEntry)).status, 201);
  store.storeCandidates(owner, 'review', [entry], []);
  const [pending] = (await api(owner, 'GET', base + '?status=pending')).body.items;
  const seen = provider(t, () => ({ coach_contract: 1, answer: 'Use a comfortable load.' }));

  async function ask(uid, excludedText) {
    const calls = seen.length;
    const result = await api(uid, 'POST', '/api/coach/ask', {
      text: 'How should I train today?', uid: uid === owner ? other : owner,
      memories: [forged], longTermMemory: [forged]
    });
    assert.equal(result.status, 202);
    await until(() => jobs.status(uid).last?.id === result.body.job.id);
    assert.equal(jobs.status(uid).last.outcome, 'ready');
    assert.equal(seen.length, calls + 1);
    const input = seen[calls];
    assert.equal(input.task, 'ask');
    const encoded = JSON.stringify(input);
    for (const text of [forged.text, ...excludedText]) assert.ok(!encoded.includes(text));
    return input;
  }

  assert.ok(!Object.hasOwn(await ask(owner, [entry.text, otherEntry.text]), 'longTermMemory'));
  assert.equal((await api(owner, 'POST', base + '/confirm', { id: pending.id })).body.confirmed, 1);
  assert.deepEqual((await ask(owner, [otherEntry.text])).longTermMemory, [entry]);
  assert.deepEqual((await ask(other, [entry.text])).longTermMemory, [otherEntry]);
  const edited = { category: 'preference', text: 'Prefers neutral grip rows.', evidence: ['2026-11-13'] };
  assert.equal((await api(owner, 'POST', base + '/update', { id: pending.id, ...edited })).status, 200);
  assert.deepEqual((await ask(owner, [entry.text, otherEntry.text])).longTermMemory, [edited]);
  assert.equal((await api(owner, 'POST', base + '/delete', { id: pending.id })).status, 200);
  assert.ok(!Object.hasOwn(await ask(owner, [entry.text, edited.text, otherEntry.text]), 'longTermMemory'));
});

test('scheduled reviews and distillation only send archived observations after memory consent', async t => {
  const uid = 'upgraded-memory-consent';
  setup(uid, BASE_CONSENT_VERSION);
  const { item } = store.addMemory(uid, entry);
  const seen = provider(t, input => input.task === 'distill'
    ? { coach_contract: 1, memories: [] }
    : { coach_contract: 1, nochange: true, reading: 'Steady.' });
  async function review() {
    const start = seen.length;
    const job = jobs.enqueue(uid, { kind: 'review', trigger: 'scheduled' });
    await until(() => seen.length === start + 2 && jobs.status(uid).last?.id === job.id);
    assert.equal(jobs.status(uid).last.outcome, 'nochange');
    return seen.slice(start);
  }
  const [oldReview, oldDistill] = await review();
  assert.ok(!Object.hasOwn(oldReview, 'longTermMemory'));
  assert.deepEqual(oldDistill.existingMemories, []);
  assert.deepEqual(store.listMemory(uid).items, [item]);

  setup(uid, MEMORY_CONSENT_VERSION);
  const [newReview, newDistill] = await review();
  assert.deepEqual(newReview.longTermMemory, [entry]);
  assert.deepEqual(newDistill.existingMemories, [{ category: entry.category, text: entry.text, status: 'confirmed' }]);
});

test('server jobs refresh monthly history after consent, backfills and deletions', async t => {
  const uid = 'monthly-history';
  const state = sampleState({ workouts: Array.from({ length: 25 }, (_, i) => ({
    d: new Date(Date.UTC(2018, i, 1)).toISOString().slice(0, 10), entries: [], note: 'private workout note'
  })) });
  state.monthlySummaries = [{ month: 'forged', sessions: 999 }];
  const seen = provider(t, () => ({ coach_contract: 1, nochange: true, reading: 'Steady.', memories: [] }));
  async function review() {
    writeState(dir, uid, state);
    const start = seen.length;
    const job = jobs.enqueue(uid, { kind: 'review', trigger: 'scheduled' });
    await until(() => seen.length === start + 2 && jobs.status(uid).last?.id === job.id);
    return seen[start];
  }
  const archive = () => JSON.parse(fs.readFileSync(docPath(uid)));
  state.coach.consent.version = BASE_CONSENT_VERSION;
  assert.equal((await review()).monthlySummaries, undefined);
  assert.equal(fs.existsSync(docPath(uid)), false);
  state.coach.consent.version = MEMORY_CONSENT_VERSION;
  const first = await review();
  assert.equal(first.monthlySummaries.length, 24);
  assert.deepEqual(first.monthlySummaries[0], { month: '2018-02', sessions: 1, trainingDays: 1, workSets: 0 });
  assert.deepEqual(first.window.workouts, []);
  assert.ok(!JSON.stringify(first).includes('private workout note'));
  const original = archive().monthlySummaries;
  assert.equal(original.length, 25);
  assert.equal(original[0].month, '2018-01');
  assert.ok(Number.isFinite(original[0].updatedAt));
  await review();
  assert.deepEqual(archive().monthlySummaries, original);
  state.workouts.shift();
  state.workouts.push({ d: '2018-02-02', entries: [{ id: '0001', sets: [{ done: true, r: 8, w: 10 }] }] });
  const amended = await review();
  assert.deepEqual(amended.monthlySummaries[0], { month: '2018-02', sessions: 2, trainingDays: 2, workSets: 1 });
  assert.equal(archive().monthlySummaries.length, 24);
  assert.deepEqual(archive().monthlySummaries[1], original[2]);
  state.workouts = [];
  assert.equal((await review()).monthlySummaries, undefined);
  assert.deepEqual(archive().monthlySummaries, []);
  jobs.clearUser(uid);
  assert.equal(fs.existsSync(docPath(uid)), false);
});

test('a debrief for an archived workout cannot fall back to a different recent workout', async t => {
  const uid = 'archived-debrief';
  const state = sampleState();
  state.coach.consent.version = MEMORY_CONSENT_VERSION;
  state.workouts.unshift({ id: 'old', start: Date.UTC(2001, 0, 4), note: 'old note', entries: [] });
  writeState(dir, uid, state);
  const seen = provider(t, () => ({ coach_contract: 1, answer: 'Latest session.' }));
  const old = await api(uid, 'POST', '/api/coach/debrief', { workoutId: 'old', timeZone: 'Asia/Singapore' });
  assert.equal(old.status, 202);
  await until(() => jobs.status(uid).last?.id === old.body.job.id);
  assert.equal(jobs.status(uid).last.errorClass, 'noworkout');
  assert.equal(seen.length, 0);
  const ask = await api(uid, 'POST', '/api/coach/ask', { text: 'Compare my activity.', timeZone: 'Asia/Singapore' });
  await until(() => jobs.status(uid).last?.id === ask.body.job.id);
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].monthlySummaries, [{ month: '2001-01', sessions: 1, trainingDays: 1, workSets: 0 }]);
  assert.deepEqual(seen[0].window.workouts.map(w => w.d), [state.workouts[1].d]);
  assert.ok(!JSON.stringify(seen[0]).includes('old note'));
});

test('a queued coach request reads edits made before its provider slot opens', async t => {
  const uid = 'queued-context';
  setup(uid);
  const { item } = store.addMemory(uid, entry);
  const edited = { ...entry, text: 'Prefers rows with a lighter load.' };
  const gate = Promise.withResolvers();
  const seen = provider(t, async () => {
    await gate.promise;
    return { coach_contract: 1, answer: 'Try a lighter set.' };
  });
  let queued;
  try {
    for (const blocker of ['occupied-context-a', 'occupied-context-b']) {
      setup(blocker);
      jobs.enqueue(blocker, { kind: 'ask', note: 'What is a set?' });
    }
    await until(() => seen.length === 2);
    queued = jobs.enqueue(uid, { kind: 'ask', note: 'How should I train?' });
    assert.equal(jobs.status(uid).job.state, 'queued');
    assert.equal((await api(uid, 'POST', base + '/update', { id: item.id, ...edited })).status, 200);
  } finally {
    gate.resolve();
  }
  await until(() => jobs.status(uid).last?.id === queued.id);
  assert.equal(jobs.status(uid).last.outcome, 'ready');
  assert.equal(seen.length, 3);
  assert.deepEqual(seen[2].longTermMemory, [edited]);
});

test('a damaged memory archive leaves coach requests usable and its contents intact', async t => {
  const uid = 'damaged-context';
  setup(uid);
  store.addMemory(uid, entry);
  const damaged = '{"items":[';
  fs.writeFileSync(docPath(uid), damaged);
  const seen = provider(t, () => ({ coach_contract: 1, answer: 'Try a comfortable load.' }));
  const result = await api(uid, 'POST', '/api/coach/ask', { text: 'How should I train?' });
  assert.equal(result.status, 202);
  await until(() => jobs.status(uid).last?.id === result.body.job.id);
  assert.equal(jobs.status(uid).last.outcome, 'ready');
  assert.equal(seen.length, 1);
  assert.ok(!Object.hasOwn(seen[0], 'longTermMemory'));
  assert.equal(fs.readFileSync(docPath(uid), 'utf8'), damaged);
});

for (const [kind, outcome] of [['review','nochange'], ['review','ready'], ['debrief','ready']]) {
  test(kind + ' ' + outcome + ' delivers first, then distills once without charging twice', async t => {
    const uid = kind + '-' + outcome;
    const date = setup(uid);
    store.addMemory(uid, { category: 'other', text: 'Logs per-hand load.' });
    const gate = Promise.withResolvers();
    const seen = provider(t, async input => {
      if (input.task === 'distill') return gate.promise;
      if (kind === 'debrief') return { coach_contract: 1, summary: 'Good session.', score: 8, highlights: ['Solid rows.'] };
      if (outcome === 'nochange') return { coach_contract: 1, nochange: true, reading: 'Steady.' };
      return { coach_contract: 1, summary: 'Ease off.', evidence: { from: date, to: date, sessions: 1 },
        changes: [{ id: 'c1', type: 'sets', target: { routineId: 'r1', exId: '0001' }, before: 3, after: 2, why: 'Stalled.' }] };
    });
    const result = await api(uid, 'POST', '/api/coach/' + kind, { workoutId: 'w1' });
    assert.equal(result.status, 202);
    await until(() => seen.length === 2);
    assert.equal(jobs.status(uid).job, null);
    assert.equal(jobs.status(uid).last.outcome, outcome);
    assert.equal(jobs.capState(uid).used, 1);
    assert.deepEqual(seen[0].longTermMemory, [{ category: 'other', text: 'Logs per-hand load.', evidence: [] }]);
    const input = seen[1];
    assert.equal(input.source, kind);
    assert.ok(!Object.hasOwn(input, 'longTermMemory'));
    assert.deepEqual(Object.keys(input.meta).sort(), ['lang','today','unit']);
    assert.deepEqual(input.existingMemories, [{ category: 'other', text: 'Logs per-hand load.', status: 'confirmed' }]);
    if (kind === 'review') assert.equal(input.trainingData.window.workouts[0].d, date);
    else assert.equal(input.trainingData.session.d, date);
    assert.ok(!('plan' in input) && !('library' in input));
    assert.equal(store.listMemory(uid).counts.pending, 0);
    gate.resolve({ coach_contract: 1, memories: [{ ...entry, evidence: [date], status: 'confirmed' }] });
    await until(() => store.listMemory(uid).counts.pending === 1);
    const [saved] = store.listMemory(uid, 'pending').items;
    assert.equal(saved.source, kind);
    assert.equal(saved.status, 'pending');
    assert.equal(jobs.readUser(uid).history.length, 1);
    assert.equal(seen.length, 2);
    assert.equal((await api(uid, 'POST', base + '/confirm', { id: saved.id })).body.confirmed, 1);
  });
}

test('distill omits private legacy memories while the owner can still correct them', async t => {
  const uid = 'private-history';
  setup(uid);
  const safe = store.addMemory(uid, entry).item;
  const legacy = { ...safe, id: 'mem_000000000abc', category: 'injury', text: '训练备注：医生诊断是肩袖损伤。' };
  const archive = JSON.parse(fs.readFileSync(docPath(uid)));
  archive.items.push(legacy);
  fs.writeFileSync(docPath(uid), JSON.stringify(archive));
  const seen = provider(t, async input => input.task === 'distill'
    ? { coach_contract: 1, memories: [] } : { coach_contract: 1, nochange: true, reading: 'Steady.' });
  jobs.enqueue(uid, { kind: 'review' });
  await until(() => seen.length === 2);
  assert.deepEqual(seen[1].existingMemories, [{ category: safe.category, text: safe.text, status: safe.status }]);
  assert.deepEqual(store.listMemory(uid).items, [safe, legacy]);
  const corrected = await api(uid, 'POST', base + '/update', { id: legacy.id, text: '卧推时肩部不适。' });
  assert.equal(corrected.status, 200);
});

for (const edit of ['delete', 'rewrite', 'remove-date']) {
  test('distillation respects a memory ' + edit + ' during the foreground review', async t => {
    const uid = 'review-memory-' + edit;
    const date = setup(uid);
    const old = { ...entry, evidence: [date] };
    const item = store.addMemory(uid, old).item;
    const fresh = { category: 'lifestyle', text: 'Trains on Friday mornings.', evidence: [date] };
    const gate = Promise.withResolvers();
    const seen = provider(t, input => input.task === 'review' ? gate.promise
      : { coach_contract: 1, memories: [old, fresh] });
    const job = jobs.enqueue(uid, { kind: 'review' });
    try {
      await until(() => seen.length === 1);
      assert.deepEqual(seen[0].longTermMemory, [old]);
      const result = edit === 'delete' ? await api(uid, 'POST', base + '/delete', { id: item.id })
        : await api(uid, 'POST', base + '/update', edit === 'rewrite'
          ? { id: item.id, text: 'Prefers bodyweight rows.' } : { id: item.id, evidence: [] });
      assert.equal(result.status, 200);
    } finally {
      gate.resolve({ coach_contract: 1, nochange: true, reading: 'Keep the pulling work. {{memory:1}}' });
    }
    await until(() => store.listMemory(uid).items.some(m => m.text === fresh.text));
    assert.equal(jobs.status(uid).last.id, job.id);
    assert.equal(jobs.status(uid).last.outcome, 'nochange');
    assert.equal(seen.length, 2);
    assert.deepEqual(seen[1].coachResult, {});
    const items = store.listMemory(uid).items;
    assert.deepEqual(items.filter(m => m.status === 'pending').map(m => m.text), [fresh.text]);
    const kept = items.filter(m => m.status === 'confirmed');
    if (edit === 'delete') assert.deepEqual(kept, []);
    else {
      assert.equal(kept.length, 1);
      assert.equal(kept[0].id, item.id);
      assert.equal(kept[0].text, edit === 'rewrite' ? 'Prefers bodyweight rows.' : old.text);
      assert.deepEqual(kept[0].evidence, edit === 'remove-date' ? [] : [date]);
    }
  });
}

for (const edit of ['delete', 'rewrite']) {
  test('a concurrent ' + edit + ' invalidates even paraphrases in the active distillation', async t => {
    const uid = edit + '-during-distillation';
    const date = setup(uid);
    const kept = store.addMemory(uid, { ...entry, evidence: [date] }).item;
    const later = { category: 'other', text: 'Logs per-hand load.', evidence: [date] };
    const paraphrase = { ...later, text: 'Dumbbell numbers in the journal represent the weight of a single bell.' };
    const fresh = { category: 'lifestyle', text: 'Trains in the mornings.', evidence: [date] };
    const reviewing = Promise.withResolvers();
    const extracting = Promise.withResolvers();
    const seen = provider(t, input => {
      if (input.task === 'review') return reviewing.promise;
      return input.existingMemories.some(m => m.text === later.text) ? extracting.promise
        : { coach_contract: 1, memories: [fresh] };
    });
    jobs.enqueue(uid, { kind: 'review' });
    try {
      await until(() => seen.length === 1);
      const added = await api(uid, 'POST', base, later);
      assert.equal(added.status, 201);
      reviewing.resolve({ coach_contract: 1, nochange: true, reading: 'Steady.' });
      await until(() => seen.length === 2);
      assert.deepEqual(seen[1].coachResult, { reading: 'Steady.' });
      assert.ok(seen[1].existingMemories.some(m => m.text === later.text));
      const id = added.body.item.id;
      const res = edit === 'delete' ? await api(uid, 'POST', base + '/delete', { id })
        : await api(uid, 'POST', base + '/update', { id, text: 'Logs total load.' });
      assert.equal(res.status, 200);
    } finally {
      reviewing.resolve({ coach_contract: 1, nochange: true, reading: 'Steady.' });
      extracting.resolve({ coach_contract: 1, memories: [paraphrase, fresh] });
    }
    await until(() => store.listMemory(uid).counts.pending > 0);
    assert.equal(seen.length, 3);
    assert.deepEqual(seen[2].coachResult, {});
    assert.ok(!seen[2].existingMemories.some(m => m.text === later.text));
    const preserved = store.listMemory(uid, 'confirmed').items;
    assert.deepEqual(preserved[0], kept);
    assert.deepEqual(preserved.slice(1).map(m => m.text), edit === 'delete' ? [] : ['Logs total load.']);
    assert.deepEqual(store.listMemory(uid, 'pending').items.map(m => m.text), [fresh.text]);
    assert.equal(jobs.capState(uid).used, 1);
  });
}

test('a second edit during re-extraction discards that batch without another retry', async t => {
  const uid = 'unstable-extraction';
  const date = setup(uid);
  const original = store.addMemory(uid, { ...entry, evidence: [date] }).item;
  const reply = { coach_contract: 1, memories: [{ ...entry, text: 'Prefers pulling work.', evidence: [date] }] };
  const seen = provider(t, input => {
    if (input.task === 'review') return { coach_contract: 1, nochange: true, reading: 'Steady.' };
    const text = input.existingMemories[0].text === original.text ? 'Likes chin-ups.' : 'Likes leg presses.';
    store.updateMemory(uid, { id: original.id, text });
    return reply;
  });
  jobs.enqueue(uid, { kind: 'review' });
  await until(() => seen.length === 3);
  await turn();
  assert.equal(seen.length, 3);
  assert.deepEqual(store.listMemory(uid).items.map(m => m.text), ['Likes leg presses.']);
});

test('distill failure leaves the original review available', async t => {
  const uid = 'failed-distill';
  setup(uid);
  const warning = t.mock.method(console, 'warn', () => {});
  const seen = provider(t, async input => {
    if (input.task === 'distill') throw new Error('provider unavailable');
    return { coach_contract: 1, nochange: true, reading: 'Steady.' };
  });
  jobs.enqueue(uid, { kind: 'review' });
  await until(() => warning.mock.callCount() > 0);
  assert.equal(seen.length, 2);
  assert.equal(jobs.status(uid).last.outcome, 'nochange');
  assert.equal(jobs.capState(uid).used, 1);
  assert.deepEqual(store.listMemory(uid).items, []);
});

test('failed reviews and successful chat answers never trigger distillation', async t => {
  const uid = 'no-trigger';
  setup(uid);
  const seen = provider(t, async input => input.task === 'ask'
    ? { coach_contract: 1, answer: 'It means one more rep.' } : { coach_contract: 1, invalid: true });
  jobs.enqueue(uid, { kind: 'review' });
  await until(() => jobs.status(uid).last?.outcome === 'failed');
  jobs.enqueue(uid, { kind: 'ask', note: 'What is one rep?' });
  await until(() => jobs.status(uid).last?.kind === 'ask');
  assert.equal(jobs.status(uid).last.outcome, 'ready');
  assert.ok(seen.every(input => input.task !== 'distill'));
  assert.deepEqual(store.listMemory(uid).items, []);
});

test('forget cancels in-flight distillation, even if the adapter returns after deletion', async t => {
  const uid = 'forgotten';
  const date = setup(uid);
  const gate = Promise.withResolvers();
  let signal;
  provider(t, async (input, s) => {
    if (input.task === 'distill') { signal = s; return gate.promise; }
    return { coach_contract: 1, nochange: true, reading: 'Stable.' };
  });
  jobs.enqueue(uid, { kind: 'review' });
  await until(() => signal);
  jobs.clearUser(uid);
  assert.ok(signal.aborted);
  gate.resolve({ coach_contract: 1, memories: [{ ...entry, evidence: [date] }] });
  await turn();
  assert.equal(fs.existsSync(docPath(uid)), false);
  assert.deepEqual(jobs.readUser(uid).history, []);
});
