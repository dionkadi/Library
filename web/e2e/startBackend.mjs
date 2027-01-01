import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');
const binPath = path.join(repoRoot, 'backend', 'target', 'debug', 'personal-library');
const port = process.env.E2E_PORT || '18089';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'personal-library-e2e-'));

const env = {
  ...process.env,
  BIND_ADDR: `127.0.0.1:${port}`,
  DATABASE_PATH: path.join(tmpDir, 'library.db'),
  STORAGE_BACKEND: 'local',
  LOCAL_STORAGE_DIR: path.join(tmpDir, 'storage'),
  PUBLIC_BASE_URL: `http://127.0.0.1:${port}`,
  JWT_SECRET: 'e2e-jwt-secret-at-least-thirty-two-bytes-long',
  BOOTSTRAP_TOKEN: 'e2e-boot-token',
  COOKIE_SECURE: 'false',
};

const child = spawn(binPath, [], {
  cwd: path.join(repoRoot, 'backend'),
  env,
  stdio: 'inherit',
});

function cleanup() {
  if (!child.killed) {
    child.kill('SIGTERM');
  }
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // best-effort temp dir cleanup
  }
}

process.on('SIGINT', () => {
  cleanup();
  process.exit(0);
});
process.on('SIGTERM', () => {
  cleanup();
  process.exit(0);
});

child.on('exit', (code) => {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
  process.exit(code ?? 0);
});
