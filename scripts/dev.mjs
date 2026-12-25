#!/usr/bin/env node
// Starts PictoPy's backend, sync microservice, and Tauri dev app together.

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const BACKEND_URL = 'http://localhost:52123';
export const SYNC_URL = 'http://localhost:52124';

const HELP = `Usage: node scripts/dev.mjs [options]

Options:
  --update     Incrementally install/sync npm and pip deps (exits unless paired with a start flag)
  --isolated   Use a temporary XDG data/config dir on Linux (reuses ONNX_Exports; removed on exit)
  --headless   Start only backend and sync-microservice
  --restart    Shut down already-running backend/sync services before starting
  -h, --help   Show this help message
`;

export function parseCliArgs(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      update: { type: 'boolean', default: false },
      isolated: { type: 'boolean', default: false },
      headless: { type: 'boolean', default: false },
      restart: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (positionals.length > 0) {
    throw new Error(`Unexpected argument: ${positionals[0]}`);
  }
  return values;
}

export function getPythonPath(serviceDir, venvName, platform = process.platform) {
  const rel = platform === 'win32' ? path.join('Scripts', 'python.exe') : path.join('bin', 'python');
  return path.join(REPO_ROOT, serviceDir, venvName, rel);
}

export function buildIsolatedEnv(baseEnv, sessionRoot, platform = process.platform) {
  if (platform !== 'linux') {
    throw new Error('--isolated relies on XDG_DATA_HOME/XDG_CONFIG_HOME and is Linux-only.');
  }
  return {
    ...baseEnv,
    XDG_DATA_HOME: path.join(sessionRoot, 'data'),
    XDG_CONFIG_HOME: path.join(sessionRoot, 'config'),
  };
}

function prefixOutput(stream, tag, writer) {
  let buf = '';
  stream.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() ?? '';
    for (const line of lines) writer.write(`[${tag}] ${line}\n`);
  });
  stream.on('end', () => {
    if (buf) writer.write(`[${tag}] ${buf}\n`);
  });
}

function spawnService(tag, cmd, args, cwd, env) {
  const isWinCmd = process.platform === 'win32' && /\.cmd$/i.test(cmd);
  const child = spawn(cmd, args, {
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: isWinCmd,
  });
  prefixOutput(child.stdout, tag, process.stdout);
  prefixOutput(child.stderr, tag, process.stderr);
  return child;
}

async function isHealthy(url, timeoutMs = 1500) {
  try {
    return (await fetch(`${url}/health`, { signal: AbortSignal.timeout(timeoutMs) })).ok;
  } catch {
    return false;
  }
}

async function waitForHealth(label, url, child, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`${label} exited with code ${child.exitCode} before becoming healthy.`);
    }
    if (await isHealthy(url)) return;
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`${label} failed health check at ${url}/health within ${timeoutMs / 1000}s.`);
}

async function stopService(url) {
  try {
    await fetch(`${url}/shutdown`, { method: 'POST', signal: AbortSignal.timeout(2000) });
  } catch {
    // Already stopped or unreachable.
  }
}

async function waitForDown(label, url, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await isHealthy(url, 800))) return;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`${label} is still responding at ${url}/health.`);
}

function waitForExit(children, timeoutMs) {
  return Promise.race([
    Promise.all(
      children.map((c) =>
        c.exitCode !== null ? Promise.resolve() : new Promise((resolve) => c.once('exit', resolve)),
      ),
    ),
    new Promise((resolve) => setTimeout(resolve, timeoutMs)),
  ]);
}

function killTree(child) {
  if (child.exitCode !== null || child.pid === undefined) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    return;
  }
  try {
    child.kill('SIGTERM');
  } catch (err) {
    if (err?.code !== 'ESRCH') throw err;
  }
}

function runStep(cmd, args, cwd) {
  const isWinCmd = process.platform === 'win32' && /\.cmd$/i.test(cmd);
  const res = spawnSync(cmd, args, { cwd, stdio: 'inherit', shell: isWinCmd });
  if (res.status !== 0) {
    throw new Error(`Command failed (${res.status}): ${cmd} ${args.join(' ')}`);
  }
}

function updateDeps(backendPy, syncPy) {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  runStep(npm, ['install'], REPO_ROOT);
  runStep(npm, ['install'], path.join(REPO_ROOT, 'frontend'));
  runStep(backendPy, ['-m', 'pip', 'install', '-r', 'requirements.txt', '-r', 'requirements-lint.txt'], path.join(REPO_ROOT, 'backend'));
  runStep(syncPy, ['-m', 'pip', 'install', '-r', 'requirements.txt'], path.join(REPO_ROOT, 'sync-microservice'));
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(HELP);
    return 0;
  }

  const backendPy = getPythonPath('backend', '.env');
  const syncPy = getPythonPath('sync-microservice', '.sync-env');
  for (const [label, py] of [['backend', backendPy], ['sync-microservice', syncPy]]) {
    if (!fs.existsSync(py)) {
      throw new Error(`Missing ${label} virtualenv (${py}). Run \`npm run setup\` first.`);
    }
  }

  if (opts.update) {
    updateDeps(backendPy, syncPy);
    if (!opts.isolated && !opts.headless && !opts.restart) return 0;
  }

  let childEnv = { ...process.env };
  let sessionRoot = null;
  if (opts.isolated) {
    buildIsolatedEnv(childEnv, path.join(os.tmpdir(), 'pictopy-dev-pending'));
  }

  const backendUp = await isHealthy(BACKEND_URL);
  const syncUp = await isHealthy(SYNC_URL);
  if (backendUp || syncUp) {
    if (!opts.restart) {
      throw new Error('PictoPy backend/sync is already running. Pass --restart to replace it.');
    }
    if (syncUp) {
      await stopService(SYNC_URL);
      await waitForDown('sync-microservice', SYNC_URL);
    }
    if (backendUp) {
      await stopService(BACKEND_URL);
      await waitForDown('backend', BACKEND_URL);
    }
  }

  if (opts.isolated) {
    sessionRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pictopy-dev-'));
    childEnv = buildIsolatedEnv(childEnv, sessionRoot);
    fs.mkdirSync(childEnv.XDG_DATA_HOME, { recursive: true });
    fs.mkdirSync(childEnv.XDG_CONFIG_HOME, { recursive: true });
    console.log(`[session] Isolated session: ${sessionRoot}`);
  }

  const children = [];
  let cleanupPromise = null;
  const cleanup = () => {
    // Share one shutdown promise so concurrent signal and exit paths wait together.
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
      if (children.length > 0) {
        await Promise.all([stopService(SYNC_URL), stopService(BACKEND_URL)]);
        await waitForExit(children, 3000);
        const alive = children.filter((c) => c.exitCode === null);
        for (const c of alive) killTree(c);
        if (alive.length > 0) await waitForExit(alive, 1000);
      }
      if (sessionRoot) fs.rmSync(sessionRoot, { recursive: true, force: true });
    })();
    return cleanupPromise;
  };

  // npm may close piped stdout/stderr immediately on SIGINT while cleanup runs.
  for (const s of [process.stdout, process.stderr]) {
    s.on('error', (err) => {
      if (err?.code !== 'EPIPE') throw err;
    });
  }
  const onSignal = () => {
    void cleanup().finally(() => process.exit(130));
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  process.once('SIGHUP', onSignal);

  try {
    const pyEnv = { ...childEnv, PYTHONUNBUFFERED: '1' };
    // Start backend first so its lifespan initializes SQLite tables sync-microservice expects.
    const backend = spawnService('backend', backendPy, ['main.py'], path.join(REPO_ROOT, 'backend'), pyEnv);
    children.push(backend);
    await waitForHealth('backend', BACKEND_URL, backend);

    const sync = spawnService('sync', syncPy, ['main.py'], path.join(REPO_ROOT, 'sync-microservice'), pyEnv);
    children.push(sync);
    await waitForHealth('sync', SYNC_URL, sync);

    if (opts.headless) {
      console.log('[dev] Running headless (backend + sync). Press Ctrl+C to stop.');
      await new Promise((resolve) => {
        backend.once('exit', resolve);
        sync.once('exit', resolve);
      });
      await cleanup();
      return 0;
    }

    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const ui = spawnService('tauri', npm, ['run', 'tauri', 'dev'], path.join(REPO_ROOT, 'frontend'), childEnv);
    children.push(ui);
    const code = await new Promise((resolve) => ui.once('exit', (c) => resolve(c ?? 0)));
    await cleanup();
    return code;
  } catch (err) {
    await cleanup();
    throw err;
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    process.removeListener('SIGHUP', onSignal);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    });
}
