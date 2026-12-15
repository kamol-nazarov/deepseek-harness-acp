// Stands in for dsh web: a separate Harness process that opens one stored session
// in a disposable home. It prints the native user title, after an optional rename.
import { Harness } from '../src/harness.js';
import { installation } from '../src/installation.js';
import { defaults } from '../src/v2/config.js';

const [cwd, sessionId, title = null] = process.argv.slice(2);
const harness = new Harness(installation(), cwd, sessionId, defaults);
try {
  await harness.prepare(true, defaults, []);
  console.log(JSON.stringify(await harness.title(title, title && Date.now())));
} finally {
  await harness.close();
}
