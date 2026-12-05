import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { atomicWrite } from '../durable.js';
import { memoryEvidenceError, memoryTextError } from './core/memory-fields.js';

const dir = path.join(process.env.DATA_DIR || '/data', 'coach');
const LIMIT = 100;
const RETRY_WINDOW = 7 * 24 * 60 * 60 * 1000;
export class MemoryError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
function invalid(message) { throw new MemoryError('invalid', message); }
function fileFor(uid) {
  if (typeof uid !== 'string' || !/^[\w-]+$/.test(uid)) throw new Error('invalid profile id');
  return path.join(dir, uid + '-memory.json');
}
function read(uid) {
  let raw;
  try { raw = fs.readFileSync(fileFor(uid), 'utf8'); }
  catch (e) {
    if (e.code === 'ENOENT') return { version: 1, items: [], monthlySummaries: [] };
    throw e;
  }
  const doc = JSON.parse(raw);
  if (doc?.version !== 1 || !Array.isArray(doc.items) || !Array.isArray(doc.monthlySummaries)) throw new Error('unreadable memory archive');
  return doc;
}
function save(uid, doc) {
  if (doc.removedRequests) doc.removedRequests = doc.removedRequests.filter(r => r.at >= Date.now() - RETRY_WINDOW);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  atomicWrite(fileFor(uid), JSON.stringify(doc), 0o600);
}
export function forgetMemory(uid) {
  const file = fileFor(uid);
  fs.rmSync(file, { force: true });
  fs.rmSync(file + '.tmp', { force: true });
}
function counts(items) {
  const pending = items.filter(i => i.status === 'pending').length;
  return { total: items.length, pending, confirmed: items.length - pending };
}
export function listMemory(uid, status = null) {
  if (status !== null && !['pending', 'confirmed'].includes(status)) invalid('invalid status');
  const { items } = read(uid);
  return { items: status ? items.filter(i => i.status === status) : items, counts: counts(items) };
}

// Persist only computed statistics. Keep unchanged months' timestamps stable across jobs.
export function trainingMemoryContext(uid, months, now) {
  const doc = read(uid);
  const prior = new Map(doc.monthlySummaries.map(row => [row?.month, row]));
  const next = months.map(({ month, sessions, trainingDays, workSets }) => {
    const summary = `${trainingDays} training days, ${workSets} completed work sets`;
    const old = prior.get(month);
    const unchanged = old?.sessions === sessions && old.summary === summary && Number.isFinite(old.updatedAt);
    return { month, sessions, summary, updatedAt: unchanged ? old.updatedAt : now };
  });
  if (JSON.stringify(doc.monthlySummaries) !== JSON.stringify(next)) {
    doc.monthlySummaries = next;
    // A full disk must not suppress the confirmed memories we have already read.
    try { save(uid, doc); }
    catch { console.warn('coach memory: monthly summaries could not be saved'); }
  }
  return { memories: doc.items.filter(item => item.status === 'confirmed'), monthlySummaries: months };
}
function fields(input, source) {
  const text = typeof input.text === 'string' ? input.text.trim() : '';
  const error = memoryTextError(input.category, text);
  if (error) invalid(error);
  const evidence = input.evidence === undefined ? [] : input.evidence;
  const evidenceError = memoryEvidenceError(evidence, source);
  if (evidenceError) invalid(evidenceError);
  return { category: input.category, text, evidence: [...new Set(evidence)].sort() };
}
function findItem(items, id) {
  if (typeof id !== 'string' || !/^mem_[a-f0-9]{12}$/.test(id)) invalid('invalid memory id');
  const item = items.find(i => i.id === id);
  if (!item) throw new MemoryError('not_found', 'memory not found');
  return item;
}
function checkVersion(item, input) {
  if (!Object.hasOwn(input, 'expectedUpdatedAt')) return;
  if (!Number.isSafeInteger(input.expectedUpdatedAt)) invalid('invalid memory version');
  if (item.updatedAt !== input.expectedUpdatedAt) throw new MemoryError('conflict', 'memory changed');
}
const nextVersion = item => Math.max(Date.now(), item.updatedAt + 1);

function removeItem(doc, item) {
  doc.items.splice(doc.items.indexOf(item), 1);
  // Keep only the operation key after deletion so a delayed retry cannot restore the text.
  if (item.requestId) (doc.removedRequests ??= []).push({ key: item.requestId, at: Date.now() });
}
function insert(doc, values, source) {
  const items = doc.items;
  const now = Date.now();
  const item = { ...values, id: 'mem_' + randomBytes(6).toString('hex'), source,
    status: source === 'manual' ? 'confirmed' : 'pending', createdAt: now, updatedAt: now };
  items.push(item);
  if (items.length > LIMIT) {
    const pending = items.filter(i => i.status === 'pending');
    const oldest = (pending.length ? pending : items).reduce((a, b) => a.createdAt <= b.createdAt ? a : b);
    removeItem(doc, oldest);
  }
  return item;
}
export function addMemory(uid, input) {
  const doc = read(uid);
  const values = fields(input, 'manual');
  if (Object.hasOwn(input, 'requestId')) {
    const key = input.requestId;
    if (typeof key !== 'string' || !/^[a-f0-9]{32}$/.test(key)) invalid('invalid create request key');
    const existing = doc.items.find(i => i.requestId === key);
    if (existing) {
      if (existing.category !== values.category || existing.text !== values.text ||
          existing.evidence.join(',') !== values.evidence.join(',')) throw new MemoryError('conflict', 'memory changed');
      return { item: existing, counts: counts(doc.items) };
    }
    if (doc.removedRequests?.some(r => r.key === key && r.at >= Date.now() - RETRY_WINDOW)) {
      throw new MemoryError('not_found', 'created memory was removed');
    }
    values.requestId = key;
  }
  const item = insert(doc, values, 'manual');
  save(uid, doc);
  return { item, counts: counts(doc.items) };
}
export function updateMemory(uid, input) {
  if (!['text', 'category', 'evidence'].some(k => Object.hasOwn(input, k))) invalid('no editable fields');
  const doc = read(uid);
  const item = findItem(doc.items, input.id);
  checkVersion(item, input);
  const edited = fields({ ...item, ...input }, item.source);
  Object.assign(item, edited, { updatedAt: nextVersion(item) });
  save(uid, doc);
  return { item, counts: counts(doc.items) };
}
export function confirmMemory(uid, input) {
  if (Object.hasOwn(input, 'id') === Object.hasOwn(input, 'ids')) invalid('supply either id or ids');
  const ids = Object.hasOwn(input, 'id') ? [input.id] : input.ids;
  if (!Array.isArray(ids) || !ids.length || ids.length > LIMIT) invalid('invalid ids');
  const doc = read(uid);
  const items = [...new Set(ids)].map(id => findItem(doc.items, id));
  if (Object.hasOwn(input, 'expectedUpdatedAt')) {
    if (!Object.hasOwn(input, 'id')) invalid('version requires a single id');
    checkVersion(items[0], input);
  }
  const pending = items.filter(i => i.status === 'pending');
  // Older versions allowed an edit to remove all evidence. Check the entire
  // pending batch before confirming any item so the user can correct it.
  for (const item of pending) fields(item, item.source);
  for (const item of pending) Object.assign(item, { status: 'confirmed', updatedAt: nextVersion(item) });
  if (pending.length) save(uid, doc);
  return { confirmed: pending.length, items, counts: counts(doc.items) };
}
export function deleteMemory(uid, input) {
  const doc = read(uid);
  const item = findItem(doc.items, input.id);
  checkVersion(item, input);
  removeItem(doc, item);
  save(uid, doc);
  return { ok: true, deletedId: item.id, counts: counts(doc.items) };
}

// Ignore presentation and reporting phrases. Retain negation, weights, sides
// and other qualifiers: a changed observation needs a new confirmation.
function comparisonText(text) {
  return text.normalize('NFKC').toLowerCase()
    .replace(/^(?:(?:该)?用户(?:表示|反馈|提到)?[：:,，]?\s*|(?:the (?:user|lifter) (?:reports|says)(?: that)?)\s+)/, '')
    .replace(/偏好|偏爱|更喜欢/g, '喜欢')
    .replace(/\b(?:the|a|an)\s+/g, '').replace(/\bprefers\b/g, 'prefer')
    .replace(/[\s，,。!！;；]+/g, ' ').trim().replace(/\.$/, '')
    .replace(/(\p{Script=Han}) +(?=\p{Script=Han})/gu, '$1')
    // Aspect markers before repeated observations don't change the frequency.
    // Keep the count, unit, and negation in the comparison key.
    .replace(/已(?:经)?(?=连续|反复|多次)/g, '')
    .replace(/连续([一二两三四五六七八九十])(?=次|组|天|周)/g,
      (_, count) => '连续' + (count === '两' ? 2 : '零一二三四五六七八九十'.indexOf(count)))
    .replace(/(连续[零一二两三四五六七八九十百\d]+(?:次|组|天|周))(?:都|均)(?=[未没不])/g, '$1')
    .replace(/没(?:有)?(?=达到|完成)/g, '未');
}
function matches(a, b) {
  return a.category === b.category && comparisonText(a.text) === comparisonText(b.text);
}

export function storeCandidates(uid, source, memories, previousItems) {
  if (!['debrief', 'review'].includes(source)) invalid('invalid source');
  if (!memories.length) return;
  // Read again after the provider returns. A simultaneous edit, delete or
  // confirmation must survive the slow call.
  const doc = read(uid);
  let changed = false;
  for (const candidate of memories) {
    const value = fields(candidate, source);
    const item = doc.items.find(i => matches(i, value));
    if (!item) {
      if (previousItems.some(i => matches(i, value))) continue;
      insert(doc, value, source);
      changed = true;
      continue;
    }
    // The foreground coach and the distiller may have seen different versions.
    // Preserve a date removed after either snapshot even if the other is newer.
    const prior = previousItems.filter(i => i.id === item.id || (!i.id && matches(i, value)));
    const dates = value.evidence.filter(d => item.evidence.includes(d) || !prior.some(i => i.evidence?.includes(d)));
    const evidence = [...new Set([...item.evidence, ...dates])].sort().slice(-10);
    if (JSON.stringify(evidence) === JSON.stringify(item.evidence)) continue;
    Object.assign(item, { evidence, updatedAt: nextVersion(item) });
    changed = true;
  }
  if (changed) save(uid, doc);
}
