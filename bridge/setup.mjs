import { constants } from 'node:fs';
import { access, link, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ADDON_ID, HOST } from './settings.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const launcher = join(here, '.zen-native-host');
const directory = join(homedir(), '.mozilla', 'native-messaging-hosts');
const manifestPath = join(directory, `${HOST}.json`);
const marker = '# Zen Agent Bridge launcher';

function quote(value) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function readExisting(path) {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  }
}

function ownsManifest(value) {
  const manifest = JSON.parse(value);
  return manifest.name === HOST && manifest.path === launcher &&
    manifest.allowed_extensions?.length === 1 && manifest.allowed_extensions[0] === ADDON_ID;
}

async function publish(path, contents, mode, replace = false) {
  const temp = `${path}.${randomUUID()}`;
  await writeFile(temp, contents, { flag: 'wx', mode });
  try {
    if (replace) await rename(temp, path);
    else await link(temp, path);
  } finally {
    await unlink(temp).catch(() => {});
  }
}

async function main() {
  const command = process.argv[2] || 'install';
  if (process.platform !== 'linux') throw new Error('This setup script supports Linux.');
  if (!['install', 'uninstall'].includes(command)) throw new Error('Use install or uninstall.');

  const existing = await readExisting(manifestPath);
  if (existing && !ownsManifest(existing)) {
    throw new Error(`A different installation owns ${manifestPath}. Run uninstall from the earlier installation first.`);
  }
  const previousLauncher = await readExisting(launcher);
  if (previousLauncher && !previousLauncher.startsWith(`#!/bin/sh\n${marker}\n`)) {
    throw new Error(`The launcher path is already in use at ${launcher}.`);
  }

  if (command === 'uninstall') {
    if (existing) await unlink(manifestPath);
    if (previousLauncher) await unlink(launcher);
    console.log('Zen Agent Bridge companion removed.');
    return;
  }

  await access(process.execPath, constants.X_OK);
  await access(join(here, '..', 'node_modules', '@modelcontextprotocol', 'sdk', 'package.json'));
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const script = `#!/bin/sh\n${marker}\nexec ${quote(process.execPath)} ${quote(join(here, 'native-host.mjs'))} "$@"\n`;
  await publish(launcher, script, 0o700, Boolean(previousLauncher));

  if (!existing) {
    const manifest = { name: HOST, description: 'Zen Agent Bridge', path: launcher, type: 'stdio', allowed_extensions: [ADDON_ID] };
    await publish(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 0o600);
  }

  const config = { command: process.execPath, args: [join(here, 'mcp.mjs'), 'My local agent'] };
  console.log('Native Messaging companion installed. Use this stdio configuration in your MCP client.\n');
  console.log(JSON.stringify({ mcpServers: { 'zen-agent-bridge': config } }, null, 2));
}

await main().catch(error => {
  if (error.code === 'ENOENT' && error.path?.includes('node_modules')) {
    console.error('Run npm ci from the extracted package before setting up the companion.');
  } else {
    console.error(error.message);
  }
  process.exitCode = 1;
});
