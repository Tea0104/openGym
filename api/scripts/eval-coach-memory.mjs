// Run synthetic distillation inputs through the same parser, validator and repair round as Coach.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { runPipeline } from '../coach/core/pipeline.js';
import { buildPromptParts } from '../coach/core/prompt.js';
import { SCHEMAS, MEMORY_CATEGORIES } from '../coach/core/schemas.js';
import { SYSTEM_PROMPT } from '../coach/core/system-prompt.js';
import { validDate } from '../coach/core/memory-fields.js';
import { adapterFor } from '../coach/adapters/index.js';
import { fetchFor } from '../coach/node-fetch.js';
import { baseUrlFor } from '../coach/core/providers.js';
import * as config from '../coach/config.js';

const [mode, caseFile, outDir] = process.argv.slice(2);
if (!['prepare', 'server', 'compatible'].includes(mode) || !caseFile || !outDir)
  throw Error('Usage: node eval-coach-memory.mjs prepare|server|compatible CASES.jsonl NEW_OUTPUT_DIRECTORY');
const sha = data => createHash('sha256').update(data).digest('hex');
const casesText = fs.readFileSync(caseFile, 'utf8').replace(/^\uFEFF/, '');
const cases = casesText.trim().split(/\r?\n/).map(line => JSON.parse(line));
if (cases.length < 20 || new Set(cases.map(c => c.id)).size !== cases.length) throw Error('Need at least 20 unique cases');
const counts = {};
for (const { id, scenario, payload, expected } of cases) {
  if (!id || !scenario || !expected?.criterion || payload?.task !== 'distill' || payload.coach_contract !== 1 ||
      !['review', 'debrief'].includes(payload.source) || !Array.isArray(payload.existingMemories) ||
      !(expected.category === null || MEMORY_CATEGORIES.includes(expected.category))) throw Error('Invalid case ' + id);
  const data = payload.trainingData;
  const workouts = payload.source === 'review' ? data.window.workouts : [data.session, ...data.previous];
  if (!workouts.length || workouts.some(w => !validDate(w?.d))) throw Error('Invalid workout dates in ' + id);
  counts[expected.category ?? 'empty'] = (counts[expected.category ?? 'empty'] || 0) + 1;
}
if (![...MEMORY_CATEGORIES, 'empty'].every(c => counts[c])) throw Error('Missing category or empty-output controls');
const parts = buildPromptParts('distill', cases[0].payload, null);
const promptHash = sha(JSON.stringify([SYSTEM_PROMPT, parts.system, SCHEMAS.distill,
  buildPromptParts('distill', {}, { previous: '', errors: [] }).user]));
let cfg, model, env, adapter;
if (mode === 'compatible') {
  const { OPENAI_BASE_URL: baseUrl, EVAL_MODEL, OPENAI_API_KEY } = process.env;
  if (!EVAL_MODEL || !baseUrl) throw Error('Set OPENAI_BASE_URL and EVAL_MODEL for the chosen endpoint');
  cfg = { provider: 'compatible', providerOptions: { compatible: { baseUrl } } };
  env = { OPENAI_COMPAT_API_KEY: OPENAI_API_KEY };
  model = EVAL_MODEL;
} else if (mode === 'server') {
  cfg = config.load();
  if (!cfg.enabled || !adapterFor(cfg.provider) || adapterFor(cfg.provider).spawns !== false || cfg.provider === 'fixture')
    throw Error('Server evaluation requires an enabled HTTP model provider');
  const credential = config.credentialFor(process.env.EVAL_PROFILE_ID);
  if (!credential.ok) throw Error('Coach credential unavailable for the selected profile');
  env = config.jobEnv(os.tmpdir(), credential);
  model = config.modelFor(cfg);
  if (!model) throw Error('The server does not specify a model ID');
}
if (cfg) adapter = adapterFor(cfg.provider);
const timeoutMs = Math.max(60000, Number(process.env.COACH_JOB_TIMEOUT_MS) || 600000);
fs.mkdirSync(outDir); // A rerun must never replace raw answers or a human review.
const manifest = { mode, startedAt: new Date().toISOString(), casesSha256: sha(casesText), promptSha256: promptHash,
  total: cases.length, counts, provider: cfg?.provider ?? null, requestedModel: model ?? null,
  endpointHost: cfg ? new URL(baseUrlFor(cfg.provider, cfg)).host : null };
fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
fs.writeFileSync(path.join(outDir, 'cases.jsonl'), casesText);
console.log('Validated cases:', cases.length, counts);
if (mode !== 'prepare') {
  for (const { id, payload } of cases) {
    const attempts = [];
    const recordingAdapter = { spawns: false, async invoke(opts) {
      const reply = await adapter.invoke(opts);
      attempts.push({ model: reply.model || model, text: reply.code === 0 ? reply.text : null });
      return reply;
    } };
    const result = await runPipeline({ adapter: recordingAdapter, cfg, model, kind: 'distill', payload, timeoutMs,
      invokeOpts: { env, fetch: fetchFor(timeoutMs), maxTokens: cfg.maxOutputTokens } });
    const record = { id, at: new Date().toISOString(), attempts, ok: result.ok,
      memories: result.ok ? result.result.memories : null, error: result.errorClass ?? null,
      validationErrors: result.errors || [] };
    fs.appendFileSync(path.join(outDir, 'responses.jsonl'), JSON.stringify(record) + '\n');
    console.log(id, result.ok ? 'validated' : result.errorClass);
    if (!result.ok && result.errorClass !== 'unusable') { process.exitCode = 1; break; }
  }
}
