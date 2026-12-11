import {
  chmodSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  closeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const DEFAULT_ENDPOINT = 'https://mcp.tingdong.app';

export function resolveConfigDir(customDir) {
  if (customDir) return customDir;
  if (process.env.TINGDONG_AGENT_HOME) return process.env.TINGDONG_AGENT_HOME;
  const xdg = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(xdg, 'tingdong-agent');
}

function sleepSync(ms) {
  const buf = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(buf), 0, 0, ms);
}

export class CredentialStore {
  constructor(dir) {
    this.dir = resolveConfigDir(dir);
    this.filePath = join(this.dir, 'credentials.json');
    this.lockPath = join(this.dir, 'credentials.lock');
  }

  ensureDir() {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(this.dir, 0o700);
    } catch {
      // Best-effort on platforms without POSIX chmod semantics
    }
  }

  read() {
    if (!existsSync(this.filePath)) return null;
    const raw = readFileSync(this.filePath, 'utf8');
    return JSON.parse(raw);
  }

  write(data) {
    this.ensureDir();
    const tmp = `${this.filePath}.tmp.${process.pid}.${Date.now()}`;
    const body = `${JSON.stringify(data, null, 2)}\n`;
    writeFileSync(tmp, body, { mode: 0o600, encoding: 'utf8' });
    try {
      chmodSync(tmp, 0o600);
    } catch {
      // Best-effort
    }
    renameSync(tmp, this.filePath);
    try {
      chmodSync(this.filePath, 0o600);
    } catch {
      // Best-effort
    }
  }

  clear() {
    if (existsSync(this.filePath)) {
      unlinkSync(this.filePath);
    }
  }

  async withLock(fn, { timeoutMs = 10_000, staleMs = 30_000 } = {}) {
    this.ensureDir();
    const deadline = Date.now() + timeoutMs;
    let fd = null;
    while (fd === null) {
      try {
        fd = openSync(this.lockPath, 'wx', 0o600);
        writeFileSync(fd, `${process.pid}\n${Date.now()}\n`);
        closeSync(fd);
      } catch (err) {
        if (err && err.code === 'EEXIST') {
          try {
            const st = statSync(this.lockPath);
            if (Date.now() - st.mtimeMs > staleMs) {
              unlinkSync(this.lockPath);
              continue;
            }
          } catch {
            // Lock vanished between check and unlink
          }
          if (Date.now() >= deadline) {
            throw new Error(`Timed out waiting for credential lock at ${this.lockPath}`);
          }
          sleepSync(25);
          continue;
        }
        throw err;
      }
    }
    try {
      return await fn();
    } finally {
      try {
        unlinkSync(this.lockPath);
      } catch {
        // Ignore if already removed
      }
    }
  }
}
