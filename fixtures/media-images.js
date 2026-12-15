// Valid images from the encoder that Harness ships. Each format has its own size
// in pixels, so a test can tell which one it got back.
import { crc32, deflateSync } from 'node:zlib';

const decode = data => Buffer.from(data, 'base64');

// 8-bit sRGB without metadata. Harness stores these exact bytes.
export const png = decode('iVBORw0KGgoAAAANSUhEUgAAAAUAAAADCAIAAADUVFKvAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEElEQVQI12' +
  'NQ6jiDjBgI8AEESBXrI5bxLwAAAABJRU5ErkJggg==');
export const jpeg = decode('/9j/2wBDAA0JCgsKCA0LCgsODg0PEyAVExISEyccHhcgLikxMC4pLSwzOko+MzZGNywtQFdBRkxOUlNSMj5aY' +
  'VpQYEpRUk//2wBDAQ4ODhMREyYVFSZPNS01T09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0//wAARCAA' +
  'EAAcDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAT/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABQb/x' +
  'AAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCoBOGH/9k=');
export const webp = decode('UklGRjIAAABXRUJQVlA4ICYAAABwAQCdASoJAAUAAsBMJaACdAFAAAD+1iocr/52D/70f+mPUQAAAA==');
export const webpLossless = decode('UklGRh4AAABXRUJQVlA4TBEAAAAvCAABAAdQ5ooUsf+BiOh/AAA=');
export const gif = decode('R0lGODlhBgAIAIAAAExpcYgizCH5BAUAAAAALAAAAAAGAAgAAAIGjI+py30FADs=');

// Two frames each.
export const gifAnimated = decode('R0lGODlhBgAIAIAAAExpcYgizCH5BAUAAAAALAAAAAAGAAgAAAIGjI+py30FACH5BAUAAAAALAAAAA' +
  'AGAAgAgExpccwiiAIGjI+py30FADs=');
export const webpAnimated = decode('UklGRogAAABXRUJQVlA4WAoAAAACAAAABQAABwAAQU5JTQYAAAD/////AQBBTk1GKgAAAAAAAAAAA' +
  'AUAAAcAAGQAAAJWUDhMEQAAAC8FwAEAB1CRIpa5/4GI6H8AAEFOTUYqAAAAAAAAAAAABQAABwAAZAAAAFZQOEwRAAAALwXAAQAHUJEyF7H/gYj' +
  'ofwAA');

function chunk(type, data) {
  const bytes = Buffer.concat([Buffer.alloc(4), Buffer.from(type, 'latin1'), data, Buffer.alloc(4)]);
  bytes.writeUInt32BE(data.length);
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
  return bytes;
}

// A black 1-bit PNG of any size. `rows` can leave the picture unfinished, which
// only a full decode notices. `comment` adds bytes without changing the picture.
export function blackPng(width, height, { rows = height, comment = 0 } = {}) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 1;
  return Buffer.concat([png.subarray(0, 8), chunk('IHDR', header),
    ...(comment ? [chunk('tEXt', Buffer.alloc(comment, 'a'))] : []),
    chunk('IDAT', deflateSync(Buffer.alloc(rows * (1 + Math.ceil(width / 8))))), chunk('IEND', Buffer.alloc(0))]);
}
