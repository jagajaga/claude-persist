import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AccountsStore } from './accounts.js';
import { CodexAccountsStore } from './codexAccounts.js';
import { GeminiAccountsStore } from './geminiAccounts.js';
import { inOneLook, look } from './oneLook.js';

test('read once within a look, and anew after it, also when it fails', () => {
  const owner = {};
  let reads = 0;
  const read = (): number => look(owner, 'n', () => ++reads);
  assert.deepEqual([read(), read()], [1, 2]);
  assert.deepEqual(inOneLook(() => [read(), inOneLook(read), read()]), [3, 3, 3]);
  assert.throws(() => inOneLook(() => { read(); throw new Error('no'); }));
  assert.equal(read(), 5);
  assert.equal(inOneLook(() => look({}, 'n', () => 'another') + String(read())), 'another6');
});

for (const [name, make] of Object.entries({
  claude: (o: { accountsDir: string; stateDir: string; home: string }) => new AccountsStore({ claudeDir: path.join(o.home, 'main'), accountsDir: o.accountsDir, stateDir: o.stateDir }),
  gemini: (o: { accountsDir: string; stateDir: string; home: string }) => new GeminiAccountsStore({ geminiDir: path.join(o.home, 'main'), accountsDir: o.accountsDir, stateDir: o.stateDir }),
  codex: (o: { accountsDir: string; stateDir: string; home: string }) => new CodexAccountsStore({ codexDir: path.join(o.home, 'main'), accountsDir: o.accountsDir, stateDir: o.stateDir }),
})) {
  test(`the ${name} accounts are read from disk once for a list of chats, and again for the next`, (t) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-look-'));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const accountsDir = path.join(home, 'accounts');
    fs.mkdirSync(accountsDir);
    const store = make({ home, accountsDir, stateDir: home });
    const reads = t.mock.method(fs, 'readdirSync');
    const row = (): string => `${store.active} ${store.list().length}`;
    row();
    const one = reads.mock.callCount();
    assert.ok(one > 0);
    reads.mock.resetCalls();
    inOneLook(() => Array.from({ length: 50 }, row));
    assert.ok(reads.mock.callCount() <= one, `${reads.mock.callCount()} reads for 50 rows, ${one} for one`);
    reads.mock.resetCalls();
    row();
    assert.equal(reads.mock.callCount(), one);
  });
}
