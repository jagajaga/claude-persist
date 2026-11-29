import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const folder = path.join(path.dirname(new URL(import.meta.url).pathname), '..', '..', '.github', 'workflows');

/** The runners a workflow names, whether straight in `runs-on` or through a matrix. */
function runners(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.replace(/(^|\s)#.*$/, ''))
    .flatMap((line) => /^\s*(?:-\s*)?(?:runs-on|runner|os)\s*:\s*(.*?)\s*$/.exec(line)?.[1] ?? [])
    .filter((name) => !/^\$\{\{\s*matrix\.(runner|os)\s*\}\}$/.test(name));
}

/**
 * Mac builds run on hq-mac, never on GitHub's machines. And hq-mac must not be
 * a runner here: this repository is public, so a stranger's pull request could
 * run code on it, inside a company network. So only GitHub's own Linux and
 * Windows machines are ever named; scripts/release-mac.sh reaches hq-mac.
 */
test("no workflow runs on GitHub's Macs or on a machine of ours", () => {
  const files = fs.readdirSync(folder).filter((f) => /\.ya?ml$/.test(f));
  assert.ok(files.length >= 4, `workflows not found in ${folder}`);
  for (const file of files) {
    const named = runners(fs.readFileSync(path.join(folder, file), 'utf8'));
    assert.ok(named.length > 0, `${file} names no runner this test can read`);
    for (const name of named) assert.match(name, /^(ubuntu|windows)-[a-z0-9.-]+$/, `${file} runs on ${name}`);
  }
});

test('the check sees every way of naming a runner', () => {
  const seen = (line: string) => runners(`jobs:\n${line}`);
  assert.deepEqual(seen('    runs-on: macos-latest'), ['macos-latest']);
  assert.deepEqual(seen('          - runner: macos-15 # why'), ['macos-15']);
  assert.deepEqual(seen('    runs-on: [self-hosted, hq-mac]'), ['[self-hosted, hq-mac]']);
  assert.deepEqual(seen('        os: [ubuntu-latest, macos-latest]'), ['[ubuntu-latest, macos-latest]']);
  assert.deepEqual(seen('    runs-on: ${{ matrix.runner }}'), []);
  assert.deepEqual(seen('    runs-on:\\n      - self-hosted'), [''], 'a list on lines of its own names nothing allowed');
  assert.deepEqual(seen('    # runs-on: macos-latest'), []);
});
