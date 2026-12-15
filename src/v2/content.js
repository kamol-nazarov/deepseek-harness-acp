import { RequestError } from '@agentclientprotocol/sdk/experimental/v2';
import { MODEL } from '../harness.js';
import * as speech from './audio.js';
import { imageTypes, inspectImage, limits } from './images.js';

const mebibyte = 1024 * 1024;
const textLimit = mebibyte;
const invalid = message => RequestError.invalidParams(undefined, message);

// Harness 0.3.0-rc.2 declares image input for Flash only. For a text-only model
// it would put placeholder text in place of the picture, so refuse it instead.
const vision = new Set([MODEL]);

export function requireVision(config) {
  const live = config?.inputModalities; // The running route's own answer, when known.
  if (live ? live.includes('image') : vision.has(config?.model)) return;
  throw invalid('The selected model accepts text only. Remove the image or choose a model that accepts images.');
}

// Harness loads a skill for every standalone "/word" in a user message. Only
// text the user typed may do that, so add a backslash to each one in a file or
// a transcript. Words that already have backslashes get one more, which keeps
// the change reversible.
const quote = text => text.replace(/(^|\s)(\\*\/[a-z0-9]+(?:-[a-z0-9]+)*)(?=\s|$)/g, '$1\\$2');
const unquote = text => text.replace(/(^|\s)\\(\\*\/[a-z0-9]+(?:-[a-z0-9]+)*)(?=\s|$)/g, '$1$2');
const quoted = 'Each standalone "/word" below is written "\\/word".\n';

// Fence a file so that nothing inside it can pose as the end of the file.
function fenced(heading, text) {
  const body = quote(text);
  let longest = 2;
  for (const [run] of body.matchAll(/`+/g)) longest = Math.max(longest, run.length);
  const fence = '`'.repeat(longest + 1);
  return heading + ':\n' + (body === text ? '' : quoted) + fence + '\n' + body + '\n' + fence;
}

// The type without its parameters. An empty one counts as missing.
function mediaType(mimeType) {
  if (!mimeType) return;
  const type = mimeType.split(';', 1)[0].trim().toLowerCase();
  if (!/^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/.test(type)) throw invalid('Invalid MIME type.');
  return type === 'image/jpg' ? 'image/jpeg' : type;
}

// Harness shows the model each picture's name. Opaque URIs like data: have no
// path, and a query may hold a token, so neither is used. Never open the URI.
function fileName(uri) {
  let path = uri && URL.parse(uri)?.pathname;
  if (!path?.startsWith('/')) return;
  try { path = decodeURIComponent(path); } catch { /* Keep a malformed escape as it is. */ }
  return path.split(/[\\/]/).at(-1).trim().slice(0, 200) || undefined;
}

function decode(data) {
  const bytes = Buffer.from(data, 'base64');
  // Node skips stray characters. Harness takes only the canonical encoding.
  if (bytes.toString('base64') !== data) throw invalid('Binary data must be standard base64 with padding.');
  return bytes;
}

function utf8(bytes) {
  if (bytes.includes(0)) return;
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); } catch { /* Not text */ }
}

class Draft {
  content = [];
  // Native positions of blocks that plain text cannot describe: the length of a
  // link's name, or the form of an embedded resource. It holds no user content.
  layout = [];
  #images = 0;
  #binary = 0;
  #text = 0;

  text(text) { this.content.push({ type: 'text', text }); }
  mark(form) { this.layout.push([this.content.length, form]); }

  // Pictures and recordings share one allowance.
  reserve(size) {
    this.#binary += size;
    if (this.#binary > limits.bytes) {
      throw invalid('Images and audio can total at most ' + limits.bytes / mebibyte + ' MiB per prompt.');
    }
  }

  image(data, bytes, mimeType, uri, config) {
    if (!imageTypes.includes(mimeType)) throw invalid('Images must be PNG, JPEG, WebP or GIF.');
    requireVision(config);
    this.reserve(bytes.length);
    const found = inspectImage(bytes);
    if (found?.type !== mimeType) throw invalid('The image data is not ' + mimeType + '.');
    const { width, height, animated } = found.size ?? {};
    if (!width || !height) throw invalid('The image is incomplete or damaged.');
    if (Math.max(width, height) > limits.side || width * height > limits.pixels) {
      throw invalid('An image can have at most ' + limits.pixels / 1e6 + ' megapixels and ' +
        limits.side + ' pixels per side.');
    }
    if (++this.#images > limits.images) throw invalid('A prompt can have at most ' + limits.images + ' images.');
    let name = fileName(uri);
    // Harness sends the model a still picture, so say that the rest is missing.
    if (animated) name = (name ?? 'animation') + ' (first frame only)';
    this.content.push({ type: 'image', data, mimeType, ...(name && { name }) });
  }

  resource({ uri, mimeType, text, blob }, config) {
    const binary = typeof blob === 'string';
    const type = mediaType(mimeType);
    if (binary === (typeof text === 'string') || (!binary && imageTypes.includes(type))) {
      throw invalid('An embedded resource needs either text or a blob. Images need a blob.');
    }
    const address = uri.replace(/[\s<>\x00-\x1f\x7f]/g, encodeURIComponent);
    if (address.length > 8192) throw invalid('A resource URI can have at most 8192 characters.');
    const heading = 'Embedded resource <' + address + '>' + (type ? ' (' + type + ')' : '');
    if (binary) {
      const bytes = decode(blob);
      const generic = !type || type === 'application/octet-stream';
      const picture = generic ? inspectImage(bytes)?.type : type;
      if (imageTypes.includes(picture)) {
        this.mark('image');
        this.text(heading + ' follows as an image.');
        return this.image(blob, bytes, picture, uri, config);
      }
      // Trust the data over the label. Some clients call TypeScript video/mp2t.
      text = utf8(bytes);
      if (text === undefined) {
        throw invalid('Only PNG, JPEG, WebP or GIF images and UTF-8 text can be embedded. ' +
          'Send a resource link for other files.');
      }
    }
    this.#text += Buffer.byteLength(text);
    if (this.#text > textLimit) {
      throw invalid('Embedded text can total at most ' + textLimit / mebibyte + ' MiB per prompt. ' +
        'Send a resource link for larger files.');
    }
    this.mark(binary ? 'blob' : 'text');
    this.text(fenced(heading, text));
  }
}

const drafts = new WeakMap();

export function hasImages(prepared) {
  return drafts.get(prepared).content.some(part => part.type === 'image');
}

export function contentCapabilities(audio = speech) {
  return { image: {}, embeddedContext: {}, ...(audio.audioReady() && { audio: {} }) };
}

// Check a whole prompt before any of it is queued. The result is opaque and
// keeps only strings, so later changes to `blocks` have no effect on it.
export function prepareContent(blocks, config, audio = speech) {
  const draft = new Draft();
  for (const block of blocks) {
    switch (block.type) {
      case 'text':
        draft.text(block.text);
        break;
      case 'resource_link':
        // Give the URI to Harness as context. Never fetch or open a link in the bridge.
        draft.mark(block.name.length);
        draft.text(block.name + ' <' + block.uri + '>');
        break;
      case 'image':
        draft.image(block.data, decode(block.data), mediaType(block.mimeType), block.uri, config);
        break;
      case 'resource':
        draft.resource(block.resource, config);
        break;
      case 'audio':
        audio.validateAudio(block);
        draft.reserve(Buffer.byteLength(block.data, 'base64'));
        draft.content.push({ ...block });
        break;
      default:
        throw invalid('Unsupported content type.');
    }
  }
  if (!draft.content.some(part => part.type !== 'text' || part.text.trim())) throw invalid('Empty prompt');
  const prepared = Object.freeze({});
  drafts.set(prepared, { ...draft, audio });
  return prepared;
}

// Produce the `contentBlocks` of one SDK session/prompt request. It rejects only
// with errors meant for the client.
export async function materializeContent(prepared, { signal, cwd, config }) {
  const { content, audio } = drafts.get(prepared);
  // The model can change while a prompt waits in the queue.
  if (hasImages(prepared)) requireVision(config);
  const blocks = [];
  for (const part of content) {
    if (signal?.aborted) throw RequestError.requestCancelled();
    if (part.type === 'audio') {
      const transcript = await audio.transcribeAudio(part, { signal, cwd });
      blocks.push({ type: 'text', text: 'User-provided audio transcription:\n' + quote(transcript) });
    } else blocks.push({ ...part });
  }
  return blocks;
}

// Some damage shows only when Harness decodes the whole picture. It then fails
// session/prompt before inserting anything, and the SDK passes on just this text.
// Returns the matching client error, or undefined for any other failure.
export function refusedImage(error) {
  if (/^(?:Unsupported or malformed image|Declared image type|Image (?:type|batch|exceeds)) /.test(error?.message)) {
    return invalid('Harness refused an image. ' + error.message);
  }
}

// Small JSON for the session index. With the native message it restores links
// and embedded resources, so neither their text nor any media is stored twice.
export function contentLayout(prepared) {
  return drafts.get(prepared).layout;
}

const embedded = new RegExp('^Embedded resource <([^<>\\s]+)>(?: \\(([^()\\s]+)\\))?' +
  '(?: follows as an image\\.|:\\n(?:' + quoted.replace('\\', '\\\\') + ')?(`{3,})\\n([^]*)\\n\\3)$');

// Turn one replayed native message back into ACP blocks. A block that no longer
// matches its mark stays visible as the text Harness holds.
export function restoreContent(content, layout = []) {
  const marks = new Map(layout);
  const blocks = [];
  for (let at = 0; at < content.length; at++) {
    const block = content[at];
    const form = marks.get(at);
    const { text } = block;
    if (typeof form === 'number' && text?.slice(form, form + 2) === ' <' && text.endsWith('>')) {
      blocks.push({ type: 'resource_link', name: text.slice(0, form), uri: text.slice(form + 2, -1) });
      continue;
    }
    const [, uri, mimeType, , body] = (typeof form === 'string' && embedded.exec(text)) || [];
    const image = form === 'image' && content[at + 1];
    if (uri && image?.type === 'image') {
      at++;
      blocks.push({ type: 'resource', resource: { uri, mimeType: image.mimeType, blob: image.data } });
    } else if (body !== undefined) {
      const original = unquote(body);
      blocks.push({ type: 'resource', resource: { uri, ...(mimeType && { mimeType }),
        ...(form === 'blob' ? { blob: Buffer.from(original).toString('base64') } : { text: original }) } });
    } else blocks.push(block);
  }
  return blocks;
}
