import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MIN_VICTIM, guardMemory, largestCommand, readCommands, readMemory, tooFull, type Command, type Memory } from './memoryGuard.js';

const GB = 1024 ** 3;
const roomy: Memory = { used: 4 * GB, limit: 12 * GB, available: 15 * GB, total: 31 * GB };
const command = (pid: number, gb: number, more: Partial<Command> = {}): Command => ({ pid, rss: gb * GB, ofChat: true, engine: false, name: `job ${pid}`, ...more });

test('it steps in before the container or the machine is full, and not sooner', () => {
  assert.equal(tooFull(roomy), null);
  assert.equal(tooFull({ ...roomy, used: 8.9 * GB }), null);
  assert.match(tooFull({ ...roomy, used: 9.1 * GB }) ?? '', /9\.1 GB of 12\.0 GB/);
  // As it was on 28 December: the container within its limit, the machine not.
  assert.match(tooFull({ ...roomy, available: 2.7 * GB }) ?? '', /2\.7 GB left/);
  // No container; and a small machine, where 3 GB would be most of it.
  assert.equal(tooFull({ used: null, limit: null, available: 1 * GB, total: 8 * GB }), null);
});

test('the largest command of a chat goes; engines, the owner\'s own programs and small ones stay', () => {
  const all = [command(1, 9, { ofChat: false }), command(2, 5, { engine: true }), command(3, 1), command(4, 2), command(5, 0.4)];
  assert.equal(largestCommand(all)?.pid, 4);
  assert.equal(largestCommand(all.filter((c) => c.pid !== 3 && c.pid !== 4)), null);
});

test('one at a time until there is room, and its helplessness is said once', () => {
  let memory: Memory = { ...roomy, available: 1 * GB };
  let commands = [command(7, 3), command(8, 2)];
  const log: string[] = [];
  const killed: number[] = [];
  const guard = guardMemory((m) => log.push(m), {
    memory: () => memory,
    commands: () => commands,
    kill(pid) {
      killed.push(pid);
      commands = commands.filter((c) => c.pid !== pid);
    },
  });
  guard.check();
  assert.deepEqual(killed, [7]);
  assert.match(log[0]!, /pid 7, 3\.0 GB\): job 7/);
  memory = roomy;
  guard.check();
  assert.deepEqual(killed, [7]);
  memory = { ...roomy, available: 1 * GB };
  for (let i = 0; i < 4; i++) guard.check();
  assert.deepEqual(killed, [7, 8]);
  assert.equal(log.length, 3);
  guard.stop();
});

test('memory is read from the container and the machine; files kept in memory do not count', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-mem-'));
  const write = (file: string, text: string): void => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  write('proc/meminfo', 'MemTotal:       32000 kB\nMemFree:  1 kB\nMemAvailable:   16000 kB\n');
  assert.deepEqual(readMemory(root), { used: null, limit: null, available: 16000 * 1024, total: 32000 * 1024 });
  write('sys/fs/cgroup/memory.stat', 'anon 500\nfile 9000\n');
  write('sys/fs/cgroup/memory.max', '2000\n');
  write('sys/fs/cgroup/memory.high', 'max\n');
  assert.deepEqual([readMemory(root).used, readMemory(root).limit], [500, 2000]);
  write('sys/fs/cgroup/memory.high', '1500\n');
  assert.equal(readMemory(root).limit, 1500);
  fs.rmSync(root, { recursive: true });
});

test('a command a chat started is known by its mark, through whatever started it', { skip: process.platform !== 'linux' }, async () => {
  const hold = `const b = Buffer.alloc(${MIN_VICTIM + 50e6}, 1); console.log('ready'); setInterval(() => b, 1000)`;
  const { CLAUDE_PERSIST_SESSION: _s, CLAUDECODE: _c, ...env } = process.env;
  const start = async (extra: NodeJS.ProcessEnv) => {
    const child = spawn(process.execPath, ['-e', hold], { env: { ...env, ...extra }, stdio: ['ignore', 'pipe', 'ignore'] });
    await new Promise((r) => child.stdout.once('data', r));
    return child;
  };
  const [chats, owners] = [await start({ CLAUDE_PERSIST_SESSION: 'x' }), await start({})];
  try {
    const seen = readCommands();
    assert.deepEqual([chats, owners].map((c) => seen.find((s) => s.pid === c.pid)?.ofChat), [true, false]);
    assert.equal(seen.find((s) => s.pid === chats.pid)?.engine, false);
    assert.equal(readCommands(chats.pid).find((s) => s.pid === chats.pid)?.engine, true, 'never itself');
  } finally {
    chats.kill('SIGKILL');
    owners.kill('SIGKILL');
  }
});
