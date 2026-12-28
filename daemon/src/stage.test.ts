import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanVersions, stage } from './stage.js';

function installed(root: string, version: string): string {
  const daemon = path.join(root, 'extensions', `jaga.claude-persist-vscode-${version}-linux-x64`, 'daemon');
  fs.mkdirSync(path.join(daemon, 'dist'), { recursive: true });
  fs.mkdirSync(path.join(daemon, 'node_modules', 'sdk'), { recursive: true });
  fs.writeFileSync(path.join(daemon, 'dist', 'main.js'), version);
  fs.writeFileSync(path.join(daemon, 'node_modules', 'sdk', 'claude'), 'binary', { mode: 0o755 });
  return daemon;
}

test('a version runs from a copy that outlives the extension folder, and takes no space', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-stage-'));
  try {
    const versions = path.join(root, 'versions');
    const from = installed(root, '1.0.200');
    const entry = stage(from, versions);
    assert.equal(entry, path.join(versions, '1.0.200', 'daemon', 'dist', 'main.js'));
    const claude = path.join(versions, '1.0.200', 'daemon', 'node_modules', 'sdk', 'claude');
    assert.equal(fs.statSync(claude).ino, fs.statSync(path.join(from, 'node_modules', 'sdk', 'claude')).ino);
    fs.rmSync(path.dirname(from), { recursive: true });
    assert.equal(fs.readFileSync(entry, 'utf8'), '1.0.200');
    assert.equal(fs.statSync(claude).mode & 0o111, 0o111);
    assert.equal(stage(from, versions), entry, 'made once');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a checkout runs where it is', () => {
  assert.equal(stage('/repo/daemon', '/nowhere'), '/repo/daemon/dist/main.js');
});

test('copies are removed, but never one that something runs from or is just being made', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-stage-'));
  try {
    const versions = path.join(root, 'versions');
    const entries = ['1.0.1', '1.0.10', '1.0.2'].map((v) => stage(installed(root, v), versions));
    fs.mkdirSync(path.join(versions, '1.0.3.tmp-5'));
    assert.deepEqual(cleanVersions(versions, [entries[1]]).sort(), ['1.0.1', '1.0.2']);
    assert.deepEqual(fs.readdirSync(versions).sort(), ['1.0.10', '1.0.3.tmp-5']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
