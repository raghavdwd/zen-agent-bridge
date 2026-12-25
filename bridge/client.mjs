import { randomUUID } from 'node:crypto';
import { createConnection } from 'node:net';
import { sockets, REQUEST_TIMEOUT } from './settings.mjs';
import { readFrames, writeFrame } from './protocol.mjs';

function openSocket(path) {
  const socket = createConnection(path);
  socket.on('error', () => socket.destroy());

  let hello;
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => socket.destroy(), 2_000);
    hello = accepted => {
      clearTimeout(timer);
      if (accepted) resolve();
      else reject(new Error('The Zen tab is already connected to another client.'));
    };
    socket.once('close', () => {
      clearTimeout(timer);
      reject(new Error('The Zen bridge is unavailable.'));
    });
  });

  const pending = new Map();
  readFrames(socket, {
    onMessage(message) {
      if (message?.kind === 'hello') hello(message.accepted === true);
      if (message?.kind === 'response') {
        const entry = pending.get(message.id);
        if (entry) entry.finish(message.error, message.result);
      }
    },
    onInvalid: () => socket.destroy(),
  });

  socket.on('close', () => {
    for (const entry of pending.values()) entry.finish('Zen closed the sharing session.');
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

  return { ready, socket, request };
}

export async function discoverBridge() {
  const paths = await sockets();
  let lastError = new Error('In Zen, open Zen Agent Bridge and select Share this tab first.');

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
