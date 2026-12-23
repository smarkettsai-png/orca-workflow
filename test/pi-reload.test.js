import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { makeTempHome, REPO_ROOT } from './helpers/index.js';

test('loading the extension again picks up a changed nested source file', async (t) => {
  const temp = makeTempHome();
  t.after(temp.cleanup);
  t.after(() => delete globalThis.orcaWorkflowReloadProbe);
  for (const entry of ['package.json', 'extensions', 'src']) {
    fs.cpSync(path.join(REPO_ROOT, entry), path.join(temp.home, entry), { recursive: true });
  }
  const [entryPath] = JSON.parse(fs.readFileSync(path.join(temp.home, 'package.json'), 'utf8')).pi.extensions;
  const entryUrl = pathToFileURL(path.join(temp.home, entryPath)).href;
  const nested = path.join(temp.home, 'src', 'store', 'store.js');
  const original = fs.readFileSync(nested, 'utf8');

  for (const version of ['first', 'second']) {
    fs.writeFileSync(nested, `${original}\nglobalThis.orcaWorkflowReloadProbe = '${version}';\n`);
    const loaded = await import(`${entryUrl}?load=${version}`);
    assert.equal(typeof loaded.default, 'function');
    assert.equal(globalThis.orcaWorkflowReloadProbe, version);
  }
});
