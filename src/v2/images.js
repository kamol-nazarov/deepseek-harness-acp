import { crc32 } from 'node:zlib';

// The count, pixel and side limits are Harness's own defaults. The byte limit
// keeps a prompt and its echo, both in base64, inside a 32 MiB ACP message.
export const limits = Object.freeze({
  images: 20, bytes: 20 * 1024 * 1024, pixels: 64_000_000, side: 65_535,
});

function png(bytes) {
  let raster = false;
  let animated = false;
  for (let at = 8; at + 8 <= bytes.length;) {
    const type = bytes.toString('latin1', at + 4, at + 8);
    const end = at + 12 + bytes.readUInt32BE(at);
    if (at === 8 && type !== 'IHDR') return;
    // Decoders skip a damaged comment but never a damaged header or raster.
    if ((type === 'IHDR' || type === 'IDAT') &&
        bytes.readUInt32BE(end - 4) !== crc32(bytes.subarray(at + 4, end - 4))) return;
    if (type === 'IDAT') raster = true;
    if (type === 'acTL') animated = true;
    if (type === 'IEND') break;
    at = end;
  }
  if (raster) return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), animated };
}

function jpeg(bytes) {
  let size;
  for (let at = 2; (at = bytes.indexOf(0xff, at)) >= 0;) {
    while (bytes[at + 1] === 0xff) at++; // Fill bytes
    const marker = bytes.readUInt8(at + 1);
    if (marker <= 0x01 || (marker >= 0xd0 && marker <= 0xd8)) at += 2; // No payload
    else {
      const next = at + 2 + bytes.readUInt16BE(at + 2);
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        size = { width: bytes.readUInt16BE(at + 7), height: bytes.readUInt16BE(at + 5), animated: false };
      }
      // The end marker has to follow the scan. An EXIF thumbnail has its own.
      if (marker === 0xda) return bytes.includes('\xff\xd9', next, 'latin1') ? size : undefined;
      if (marker === 0xd9) return;
      at = next;
    }
  }
}

function webp(bytes) {
  if (bytes.readUInt32LE(4) + 8 > bytes.length) return;
  switch (bytes.toString('latin1', 12, 16)) {
    case 'VP8 ':
      if (bytes.readUIntBE(23, 3) !== 0x9d012a) return;
      return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff, animated: false };
    case 'VP8L': {
      if (bytes[20] !== 0x2f) return;
      const packed = bytes.readUInt32LE(21);
      return { width: (packed & 0x3fff) + 1, height: ((packed >>> 14) & 0x3fff) + 1, animated: false };
    }
    case 'VP8X':
      return { width: bytes.readUIntLE(24, 3) + 1, height: bytes.readUIntLE(27, 3) + 1,
        animated: (bytes[20] & 2) !== 0 };
  }
}

function gif(bytes) {
  const palette = flags => (flags & 0x80 ? 3 << ((flags & 7) + 1) : 0);
  // NaN when the data stops before its terminator, which ends the walk.
  const skip = at => {
    while (bytes[at]) at += bytes[at] + 1;
    return bytes[at] === 0 ? at + 1 : NaN;
  };
  let first;
  for (let at = 13 + palette(bytes[10]); ;) {
    if (bytes[at] === 0x21) at = skip(at + 2);
    else if (bytes[at] !== 0x2c) return first;
    else if (first) return { ...first, animated: true };
    else {
      // Decoders ignore an implausible logical screen, so measure the frame.
      const [left, top, width, height] = [1, 3, 5, 7].map(n => bytes.readUInt16LE(at + n));
      at = skip(at + 11 + palette(bytes[at + 9]));
      if (!at) return;
      first = { width: left + width, height: top + height, animated: false };
    }
  }
}

const formats = [
  ['image/png', /^\x89PNG\r\n\x1a\n/, png],
  ['image/jpeg', /^\xff\xd8\xff/, jpeg],
  ['image/webp', /^RIFF[^]{4}WEBP/, webp],
  ['image/gif', /^GIF8[79]a/, gif],
];
export const imageTypes = formats.map(([type]) => type);

// Identify an image by its bytes. `size` is missing when the data is cut off or
// damaged. Harness still decodes the whole raster before it stores an image.
export function inspectImage(bytes) {
  const head = bytes.toString('latin1', 0, 12);
  const format = formats.find(([, signature]) => signature.test(head));
  if (!format) return;
  const [type, , measure] = format;
  try {
    return { type, size: measure(bytes) };
  } catch (error) {
    if (error instanceof RangeError) return { type }; // A field lies past the end.
    throw error;
  }
}

async function stored(attachments, ref, signal) {
  try {
    const { data } = await attachments.readImage(ref, signal);
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('base64');
  } catch {
    // A missing or altered object must not stop the session from reopening.
    signal?.throwIfAborted();
  }
}

const replayBudget = Object.freeze({ message: limits.bytes, history: 64 * 1024 * 1024 });

// Runs in the private worker. Rebuild the user's prompts from this session's own
// log. It reads only images that Harness committed with a direct user message,
// and the attachment store verifies digest, type and size on each read. Never
// call it with a reference from a client. The result maps an event's seq to
// exactly one block per native block, since a saved layout counts positions.
export async function replayPrompts(events, attachments, { signal, budget = replayBudget } = {}) {
  const prompts = new Map();
  let { history } = budget;
  // The newest images win when a long session exceeds the transfer budget.
  for (const event of events.toReversed()) {
    const { seq, surfaceOp, data } = event;
    if (event.type !== 'user/message' || data.source.kind !== 'user' || (surfaceOp && surfaceOp !== 'append')) continue;
    let message = Math.min(budget.message, history);
    const content = [];
    for (const { type, text, attachment } of data.content) {
      if (type === 'text') {
        content.push({ type, text });
        continue;
      }
      const image = type === 'image' && attachment.bytes <= message &&
        await stored(attachments, attachment, signal);
      if (image) {
        message -= attachment.bytes;
        history -= attachment.bytes;
        content.push({ type, data: image, mimeType: attachment.mediaType });
      } else {
        content.push({ type: 'text', text: '[' + (type === 'image' ? 'Image unavailable' : 'Attachment') +
          (attachment?.name ? ': ' + attachment.name : '') + ']' });
      }
    }
    prompts.set(seq, content);
  }
  return prompts;
}
