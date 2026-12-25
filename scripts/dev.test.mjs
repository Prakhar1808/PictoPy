#!/usr/bin/env node
// Regression tests for scripts/dev.mjs.
// Run: node scripts/dev.test.mjs

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  REPO_ROOT,
  buildIsolatedEnv,
  getPythonPath,
  parseCliArgs,
} from './dev.mjs';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'dev.mjs');
let ran = 0;
let failed = 0;

function check(ok, label) {
  ran++;
  if (!ok) {
    failed++;
    console.error(`FAIL  ${label}`);
  }
}

function throws(fn, label) {
  ran++;
  try {
    fn();
    failed++;
    console.error(`FAIL  expected throw: ${label}`);
  } catch {
    // Expected.
  }
}

const defaults = parseCliArgs([]);
check(
  !defaults.update && !defaults.isolated && !defaults.headless && !defaults.restart && !defaults.help,
  'defaults are all false',
);

const combined = parseCliArgs(['--update', '--isolated', '--headless', '--restart']);
check(
  combined.update && combined.isolated && combined.headless && combined.restart,
  'core flags parse together',
);

check(parseCliArgs(['-h']).help === true, '-h sets help');
throws(() => parseCliArgs(['--unknown']), 'rejects unknown option');
throws(() => parseCliArgs(['extra']), 'rejects unexpected positional');

check(
  getPythonPath('backend', '.env', 'linux') === path.join(REPO_ROOT, 'backend', '.env', 'bin', 'python'),
  'linux backend python path uses .env/bin/python',
);
check(
  getPythonPath('sync-microservice', '.sync-env', 'win32') ===
    path.join(REPO_ROOT, 'sync-microservice', '.sync-env', 'Scripts', 'python.exe'),
  'win32 sync python path uses .sync-env/Scripts/python.exe',
);

const isolated = buildIsolatedEnv({ PATH: '/bin', XDG_CACHE_HOME: '/keep' }, '/tmp/sess', 'linux');
check(
  isolated.XDG_DATA_HOME === path.join('/tmp/sess', 'data') &&
    isolated.XDG_CONFIG_HOME === path.join('/tmp/sess', 'config') &&
    isolated.XDG_CACHE_HOME === '/keep',
  'buildIsolatedEnv redirects data/config and keeps XDG_CACHE_HOME',
);
throws(() => buildIsolatedEnv({}, '/tmp/sess', 'darwin'), 'buildIsolatedEnv rejects non-Linux');

const helpRun = spawnSync(process.execPath, [SCRIPT, '--help'], { encoding: 'utf8' });
check(helpRun.status === 0 && helpRun.stdout.includes('--isolated'), 'CLI --help exits 0');

const badRun = spawnSync(process.execPath, [SCRIPT, '--smoke'], { encoding: 'utf8' });
check(badRun.status === 1, 'CLI rejects removed --smoke flag');

if (failed > 0) {
  console.error(`\n${failed} of ${ran} checks failed.`);
  process.exit(1);
}
console.log(`All ${ran} dev runner checks passed.`);
