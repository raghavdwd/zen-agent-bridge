import { randomUUID } from 'node:crypto';
import { createConnection } from 'node:net';
import { sockets, REQUEST_TIMEOUT } from './settings.mjs';
import { readFrames, writeFrame } from './protocol.mjs';

function busyMessage(holder) {
  const name = holder?.label || 'another client';
  const advice = `To use it here, ask ${name} to run zen_disconnect, or select Disconnect in the Zen Agent Bridge sidebar.`;
  if (holder && !holder.connectedAt) return `The shared Zen tab is reserved by ${name}, which has not been approved yet. ${advice}`;
  const time = value => new Date(value).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  const usage = holder ? ` since ${time(holder.connectedAt)} (last request at ${time(holder.lastRequestAt)})` : '';
  return `The shared Zen tab is already connected to ${name}${usage}. ${advice}`;
}

function openSocket(path) {
  const socket = createConnection(path);
  socket.on('error', () => socket.destroy());

  let hello;
  let endReason;
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => socket.destroy(), 2_000);
    hello = ({ accepted, holder }) => {
      clearTimeout(timer);
      if (accepted === true) resolve();
      else reject(new Error(busyMessage(holder)));
    };
    socket.once('close', () => {
      clearTimeout(timer);
      reject(new Error('The Zen bridge is unavailable.'));
    });
  });

  const pending = new Map();
  readFrames(socket, {
    onMessage(message) {
      if (message?.kind === 'hello') hello(message);
      if (message?.kind === 'ended') endReason = String(message.reason || '').slice(0, 300);
      if (message?.kind === 'response') {
        const entry = pending.get(message.id);
        if (entry) entry.finish(message.error, message.result);
      }
    },
    onInvalid: () => socket.destroy(),
  });

  socket.on('close', () => {
    for (const entry of pending.values()) entry.finish(endReason || 'Zen closed the sharing session.');
  });

  function request(op, args, signal) {
    if (socket.destroyed) throw new Error('Open the extension and share the tab again.');
    if (signal?.aborted) throw new Error('The MCP client canceled the request.');

    return new Promise((resolve, reject) => {
      const id = randomUUID();
      const timer = setTimeout(() => cancel('Zen did not respond in time.'), REQUEST_TIMEOUT);

      function cancel(error) {
        if (!socket.destroyed) writeFrame(socket, { kind: 'cancel', id });
        finish(error);
      }

      function abort() {
        cancel('The MCP client canceled the request.');
      }

      function finish(error, result) {
        if (!pending.delete(id)) return;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        if (error) reject(new Error(error));
        else resolve(result);
      }

      pending.set(id, { finish });
      signal?.addEventListener('abort', abort, { once: true });
      try {
        writeFrame(socket, { kind: 'request', op, id, args });
      } catch (error) {
        finish(error.message);
      }
    });
  }

  return { ready, socket, request, endReason: () => endReason };
}

export async function discoverBridge() {
  const paths = await sockets();
  let lastError = new Error('No Zen tab is shared yet. Ask the user to open the Zen Agent Bridge sidebar on the page and select Give access.');

  for (const path of paths) {
    const bridge = openSocket(path);
    try {
      await bridge.ready;
      return bridge;
    } catch (error) {
      lastError = error;
      bridge.socket.destroy();
    }
  }

  throw lastError;
}
