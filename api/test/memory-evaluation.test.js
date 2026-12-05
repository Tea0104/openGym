import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const runner = fileURLToPath(new URL('../scripts/eval-coach-memory.mjs', import.meta.url));
const casesFile = fileURLToPath(new URL('../../docs/dev/memory-eval-cases.jsonl', import.meta.url));

test('synthetic evaluation sends only the payload, captures repair attempts and separates provider errors', async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'memory-eval-test-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const calls = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const part of req) body += part;
    const data = JSON.parse(body);
    calls.push(data.messages);
    res.setHeader('Content-Type', 'application/json');
    if (calls.length === 4) {
      res.writeHead(401);
      res.end(JSON.stringify({ error: { message: 'test authentication failure' } }));
      return;
    }
    const content = calls.length === 1 ? 'not JSON' : '{"coach_contract":1,"memories":[]}';
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const out = path.join(tmp, 'run');
  const child = spawn(process.execPath, [runner, 'compatible', casesFile, out], {
    env: { ...process.env, OPENAI_BASE_URL: 'http://127.0.0.1:' + server.address().port, OPENAI_API_KEY: '', EVAL_MODEL: 'loopback-test' },
    stdio: 'ignore'
  });
  assert.equal((await once(child, 'exit'))[0], 1);
  const rows = (await fs.readFile(path.join(out, 'responses.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(rows.map(r => r.ok), [true, true, false]);
  assert.equal(rows[0].attempts.length, 2);
  assert.equal(rows[0].attempts[0].text, 'not JSON');
  assert.equal(rows[2].error, 'auth');
  assert.equal(rows[2].attempts[0].text, null);
  const first = JSON.parse((await fs.readFile(casesFile, 'utf8')).split('\n')[0]);
  assert.ok(calls[0][1].content.includes(JSON.stringify(first.payload)));
  for (const messages of calls) {
    assert.doesNotMatch(messages[1].content, /"criterion"|"expected"|MEM-0\d\d/);
  }
});
