import { createRequire } from 'node:module';

// The byte limit dsh-base sets for the native title service.
const maxTitleBytes = 80;

// Use Harness's own rules so the client, the index and dsh web show one title.
// Returns an empty string when nothing visible is left.
export function normalizeTitle(manifest, text) {
  const { normalizeSessionTitle } = createRequire(manifest)('@deepseek-ai/dsh-session-title');
  return normalizeSessionTitle(text.toWellFormed(), maxTitleBytes);
}

// Runs in the private worker, on a live native session. dsh web can rename the
// same session, so the newer of the two user titles wins. rename() also pins the
// title, which stops Harness from replacing it with one it derives from a prompt.
export function syncTitle(titles, session, { title, titledAt }) {
  const native = titles.get(session);
  if (native?.source.kind === 'user' && (native.title === title || native.updatedAt > (titledAt ?? 0))) {
    return { title: native.title, titledAt: native.updatedAt };
  }
  if (!title) return { title: null, titledAt: null };
  const renamed = titles.rename(session, title);
  return { title: renamed.title, titledAt: renamed.updatedAt };
}
