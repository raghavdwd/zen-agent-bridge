import { randomBytes, randomUUID } from 'node:crypto';
import { chmod, unlink } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { ADDON_ID, socketDirectory } from './settings.mjs';
import { readFrames, writeFrame } from './protocol.mjs';

if (process.argv[3] !== ADDON_ID) process.exit(1);

const directory = await socketDirectory();
const path = join(directory, `bridge-${process.pid}-${randomBytes(4).toString('hex')}.sock`);
if (Buffer.byteLength(path) > 107) throw new Error('The Zen bridge socket path is too long.');

let peer;
let closing = false;

function cleanLabel(value) {
  return String(value || '').replace(/[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g, '').trim().slice(0, 60);
}

function sendToBrowser(message) {
  if (!closing) writeFrame(process.stdout, message, true);
}

const server = createServer(socket => {
  socket.on('error', () => socket.destroy());
  if (peer || closing) {
    const holder = peer && { label: peer.label, connectedAt: peer.connectedAt, lastRequestAt: peer.lastRequestAt };
    socket.end(`${JSON.stringify({ kind: 'hello', accepted: false, holder })}\n`);
    return;
  }

  const clientId = randomUUID();
  peer = { socket, clientId };
  const idle = setTimeout(() => socket.destroy(), 5_000);
  writeFrame(socket, { kind: 'hello', accepted: true });

  readFrames(socket, {
    onMessage(message) {
      if (peer?.socket !== socket) return;
      if (!message || typeof message.id !== 'string' || message.id.length > 64) {
        socket.destroy();
        return;
      }
      clearTimeout(idle);
      if (message.kind === 'cancel') {
        sendToBrowser({ kind: 'cancel', clientId, id: message.id });
      } else if (message.kind === 'request' && typeof message.op === 'string') {
        const { id, op, args } = message;
        peer.lastRequestAt = Date.now();
        if (op === 'connect' && !peer.connectedAt) {
          peer.label = cleanLabel(args?.label);
          peer.connectId = id;
        }
        sendToBrowser({ kind: 'request', clientId, id, op, args });
      } else {
        socket.destroy();
      }
    },
    onInvalid: () => socket.destroy(),
  });

  socket.on('close', () => {
    clearTimeout(idle);
    if (peer?.socket !== socket) return;
    peer = undefined;
    sendToBrowser({ kind: 'closed', clientId });
  });
});

async function stop() {
  if (closing) return;
  closing = true;
  peer?.socket.destroy();
  server.close();
  await unlink(path).catch(() => {});
  process.exit(0);
}

process.on('SIGTERM', stop);
process.on('SIGINT', stop);
process.stdin.on('end', stop);
process.stdin.on('error', stop);
process.stdout.on('error', stop);

readFrames(process.stdin, {
  native: true,
  onMessage(message) {
    if (message?.kind === 'stop') {
      void stop();
    } else if (peer && message?.kind === 'ended') {
      writeFrame(peer.socket, { kind: 'ended', reason: message.reason });
    } else if (peer && message?.kind === 'release' && message.clientId === peer.clientId) {
      const { socket } = peer;
      peer = undefined;
      writeFrame(socket, { kind: 'ended', reason: message.reason });
      socket.destroySoon();
    } else if (peer && message?.kind === 'response' && message.clientId === peer.clientId) {
      if (message.id === peer.connectId && !message.error) peer.connectedAt = Date.now();
      writeFrame(peer.socket, { kind: 'response', id: message.id, result: message.result, error: message.error });
    }
  },
  onInvalid: stop,
});

process.umask(0o177);
server.on('error', () => void stop());
server.listen(path, async () => {
  try {
    await chmod(path, 0o600);
    sendToBrowser({ kind: 'ready' });
  } catch {
    await stop();
  }
});
