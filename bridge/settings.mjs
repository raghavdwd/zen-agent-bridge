import { lstat, mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';

export const HOST = 'local.zen_agent_bridge';
export const ADDON_ID = 'zen-agent-bridge@local.invalid';
export const MAX_BYTES = 256 * 1024;
export const REQUEST_TIMEOUT = 100_000;

export async function socketDirectory() {
  const path = process.env.XDG_RUNTIME_DIR
    ? join(process.env.XDG_RUNTIME_DIR, 'zen-agent-bridge')
    : `/tmp/zen-agent-bridge-${process.getuid()}`;

  await mkdir(path, { mode: 0o700 }).catch(error => {
    if (error.code !== 'EEXIST') throw error;
  });
  const info = await lstat(path);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o777) !== 0o700) {
    throw new Error('The Zen bridge runtime directory must be private and owned by you.');
  }

  return path;
}

export async function sockets() {
  const dir = await socketDirectory();
  const names = await readdir(dir);
  const candidates = names.filter(name => /^bridge-\d+-[a-f0-9]{8}\.sock$/.test(name));
  const paths = await Promise.all(candidates.map(async name => {
    const path = join(dir, name);
    const info = await lstat(path).catch(() => null);
    if (info?.isSocket() && info.uid === process.getuid() && (info.mode & 0o777) === 0o600) {
      return path;
    }
    return null;
  }));
  return paths.filter(Boolean);
}
