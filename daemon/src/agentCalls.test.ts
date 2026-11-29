import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { originalCall } from './agentCalls.js';

test("the call that created an agent is read from whichever account has its note", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'calls-'));
  const [one, two] = ['one', 'two'].map((account) => path.join(dir, account, 'conv.jsonl'));
  const put = (transcript: string, id: string, text: string) => {
    const folder = path.join(transcript.replace('.jsonl', ''), 'subagents');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, `agent-${id}.meta.json`), text);
  };
  put(one, 'half', '{"toolUse');
  put(two, 'half', '{"toolUseId":"call-2"}');
  put(two, 'a1', '{"toolUseId":"call-1","description":"x"}');
  assert.equal(originalCall([one, two], 'a1'), 'call-1');
  assert.equal(originalCall([one, two], 'half'), 'call-2', 'one that cannot be read is passed over');
  assert.equal(originalCall([one, two], 'new'), undefined);
  fs.writeFileSync(path.join(dir, 'agent-x.meta.json'), '{"toolUseId":"outside"}');
  assert.equal(originalCall([one], '../../../agent-x'), undefined);
});
