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
import { basename, join } from 'node:path';

export const DEFAULT_ENDPOINT = 'https://mcp.tingdong.app';
export const CONFIG_SUBDIR = 'tingdong-agent';
/** Every fetch is aborted after this long (client.mjs). */
export const REQUEST_TIMEOUT_MS = 15_000;
/** A lock older than this is treated as left behind by a dead process; longer than any request it guards. */
export const LOCK_STALE_MS = 45_000;
/** How long a process waits for the lock before giving up; longer than LOCK_STALE_MS so a dead lock gets stolen. */
export const LOCK_WAIT_MS = 60_000;

/**
 * The directory that holds credentials.json. A path given by --config or TINGDONG_AGENT_HOME is a parent: the
 * credentials go in its `tingdong-agent` subdirectory, unless the path already ends in `tingdong-agent`.
 */
export function resolveConfigDir(customDir, env = process.env) {
  const base = customDir || env.TINGDONG_AGENT_HOME;
  if (base) {
    return basename(base) === CONFIG_SUBDIR ? base : join(base, CONFIG_SUBDIR);
  }
  const xdg = env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(xdg, CONFIG_SUBDIR);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class CredentialStore {
  constructor(dir) {
    this.dir = resolveConfigDir(dir);
    this.filePath = join(this.dir, 'credentials.json');
    this.lockPath = join(this.dir, 'credentials.lock');
  }

  ensureDir() {
    if (existsSync(this.dir)) {
      // Never change the mode of a directory this code did not create.
      return;
    }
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
    try {
      const data = JSON.parse(raw);
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new Error('not a JSON object');
      }
      return data;
    } catch {
      throw new Error(`Credentials file ${this.filePath} is corrupt (not a valid JSON object). Run \`tingdong-agent connect\` to replace it.`);
    }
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

  async withLock(fn, { timeoutMs = LOCK_WAIT_MS, staleMs = LOCK_STALE_MS, pollMs = 25 } = {}) {
    this.ensureDir();
    const deadline = Date.now() + timeoutMs;
    let fd = null;
    while (fd === null) {
      try {
        fd = openSync(this.lockPath, 'wx', 0o600);
        writeFileSync(fd, `${process.pid}\n${Date.now()}\n`);
        closeSync(fd);
      } catch (err) {
        fd = null;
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
          // Wait without blocking the event loop: the holder may be this same process awaiting a fetch.
          await delay(pollMs);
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
