import { endianness } from 'node:os';
import { MAX_BYTES } from './settings.mjs';

const littleEndian = endianness() === 'LE';

export function writeFrame(output, message, native = false) {
  const body = Buffer.from(JSON.stringify(message));
  if (body.length > MAX_BYTES) throw new Error('The bridge message is too large.');
  if (!native) return output.write(Buffer.concat([body, Buffer.from('\n')]));

  const header = Buffer.alloc(4);
  if (littleEndian) header.writeUInt32LE(body.length);
  else header.writeUInt32BE(body.length);
  return output.write(Buffer.concat([header, body]));
}

export function readFrames(input, { native = false, onMessage, onInvalid }) {
  let buffer = Buffer.alloc(0);
  let failed = false;

  input.on('data', chunk => {
    if (failed) return;
    buffer = Buffer.concat([buffer, chunk]);

    try {
      while (buffer.length > 0) {
        if (native && buffer.length < 4) return;

        const start = native ? 4 : 0;
        const length = native
          ? (littleEndian ? buffer.readUInt32LE() : buffer.readUInt32BE())
          : buffer.indexOf(10);

        if (length > MAX_BYTES || (length === -1 && buffer.length > MAX_BYTES)) {
          throw new Error('The bridge message is too large.');
        }
        if (length === -1 || buffer.length < start + length) return;

        const message = JSON.parse(buffer.toString('utf8', start, start + length));
        buffer = buffer.subarray(start + length + (native ? 0 : 1));
        onMessage(message);
      }
    } catch {
      failed = true;
      buffer = Buffer.alloc(0);
      onInvalid();
    }
  });
}
