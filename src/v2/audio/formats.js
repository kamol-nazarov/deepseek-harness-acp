// What browsers, phones and desktop recorders produce, with the ffmpeg reader for
// each. The signature must match the declared type, and naming the reader stops
// ffmpeg from guessing one itself, such as a playlist that opens other addresses.
const known = [
  ['wav', /^RIFF....WAVE/s, 'wav', 'x-wav', 'wave', 'vnd.wave'],
  ['mp3', /^(?:ID3|\xff[\xe2\xe3\xf2\xf3\xfa\xfb])/, 'mpeg', 'mp3'],
  ['mp4', /^....ftyp/s, 'mp4', 'm4a', 'x-m4a'],
  ['aac', /^\xff[\xf0\xf1\xf8\xf9]/, 'aac'],
  ['ogg', /^OggS/, 'ogg', 'opus'],
  ['webm', /^\x1a\x45\xdf\xa3/, 'webm'],
  ['flac', /^fLaC/, 'flac', 'x-flac'],
];

export const formats = new Map(known.flatMap(([reader, signature, ...types]) => {
  const matches = bytes => signature.test(bytes.toString('latin1', 0, 12));
  return types.map(type => ['audio/' + type, { reader, matches }]);
}));

function* boxes(bytes) {
  for (let start = 0; start + 8 <= bytes.length;) {
    let size = bytes.readUInt32BE(start);
    let header = 8;
    if (size === 1) {
      size = Number(bytes.readBigUInt64BE(start + 8));
      header = 16;
    } else if (size === 0) size = bytes.length - start;
    const end = start + size;
    if (size < header || end > bytes.length) throw new RangeError('Malformed MP4');
    yield { type: bytes.toString('latin1', start + 4, start + 8), start, end, body: bytes.subarray(start + header, end) };
    start = end;
  }
}

// Phones write an M4A's index after its sound. ffmpeg needs the index first and
// cannot rewind a pipe, so move it and correct the positions it holds. The
// alternative is putting the recording on disk.
export function streamable(bytes) {
  let sound, index;
  for (const box of boxes(bytes)) {
    if (box.type === 'mdat') sound ??= box;
    if (box.type === 'moov') {
      index = box;
      break;
    }
  }
  if (!sound || !index) return bytes;
  const moved = Buffer.from(bytes.subarray(index.start, index.end));
  let parts = [moved];
  for (const type of ['moov', 'trak', 'mdia', 'minf', 'stbl']) {
    parts = parts.flatMap(part => [...boxes(part)].filter(box => box.type === type).map(box => box.body));
  }
  for (const { type, body } of parts.flatMap(part => [...boxes(part)])) {
    if (type !== 'stco' && type !== 'co64') continue;
    const width = type === 'stco' ? 4 : 8;
    const end = 8 + body.readUInt32BE(4) * width;
    // Files are far smaller than 4 GB, so the low half of a 64-bit position is enough.
    for (let at = 8 + width - 4; at < end; at += width) {
      const position = body.readUInt32BE(at);
      if (position >= sound.start && position < index.start) body.writeUInt32BE(position + moved.length, at);
    }
  }
  return Buffer.concat([bytes.subarray(0, sound.start), moved,
    bytes.subarray(sound.start, index.start), bytes.subarray(index.end)]);
}
