// Fast offline regression checks for the Coach paths used by Pod A.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const frontend = fileURLToPath(new URL('../frontend/', import.meta.url));
const checks = [
  [root, ['scripts/build-coach-assets.mjs', '--check']],
  [root, ['scripts/build-api-docs.mjs', '--check']],
  [root, ['--test', 'api/test/coach-memory.test.js', 'api/test/coach-memory-distill.test.js', 'api/test/memory-evaluation.test.js',
    'api/test/coach-memory-privacy.test.js', 'api/test/coach-memory-payload.test.js', 'api/test/coach-memory-citations.test.js',
    'api/test/refine-change-list.test.js', 'api/test/coach-schemas.test.js',
    'api/test/prompts.test.js', 'api/test/payload.test.js', 'api/test/payload-bounds.test.js',
    'api/test/review-window.test.js', 'api/test/routes.test.js', 'api/test/openapi-routes.test.js']],
  [frontend, ['scripts/check-locales.mjs']],
  [frontend, ['scripts/check-source-strings.mjs', '--strict']],
  [frontend, ['node_modules/vitest/vitest.mjs', 'run', 'src/lib/coach-api.consent.test.js',
    'src/lib/coach-api.schedule.test.js', 'src/lib/coach-parity.test.js', 'src/views/CoachChat.no-coach.test.jsx',
    'src/components/CoachConsentSheet.test.jsx', 'src/components/CoachActions.test.jsx', 'src/views/CoachIntake.test.jsx',
    'src/views/CoachMemory.test.jsx']]
];

for (const [cwd, args] of checks) {
  const result = spawnSync(process.execPath, args, { cwd, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
