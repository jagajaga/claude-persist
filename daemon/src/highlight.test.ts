import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MAX_HIGHLIGHT_BYTES, highlightFile, languageFor, themeFor } from './highlight.js';

const known = (l: string) => ['kotlin', 'typescript', 'docker', 'make', 'python', 'text', 'json', 'shellscript'].includes(l);
const write = (name: string, body: string) => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cp-hl-')), name);
  fs.writeFileSync(file, body);
  return file;
};

test('language: by extension, by well-known name, text when unknown', () => {
  assert.equal(languageFor('/w/Main.kt', known), 'kotlin');
  assert.equal(languageFor('/w/build.gradle.kts', known), 'kotlin');
  assert.equal(languageFor('/w/app.ts', known), 'typescript');
  assert.equal(languageFor('/w/Dockerfile', known), 'docker');
  assert.equal(languageFor('/w/Makefile', known), 'make');
  assert.equal(languageFor('/w/run.sh', known), 'shellscript');
  assert.equal(languageFor('/w/notes.weird', known), 'text');
  assert.equal(languageFor('/w/README', known), 'text');
});

test('highlight: a TypeScript file comes back as coloured spans, line by line', async () => {
  const file = write('a.ts', 'const answer: number = 42;\n// done\n');
  const h = await highlightFile(file);
  assert.equal(h.language, 'typescript');
  assert.equal(h.theme, 'light-plus');
  assert.ok(h.lines.length >= 2);
  assert.equal(h.lines[0].map((s) => s[0]).join(''), 'const answer: number = 42;');
  const colours = new Set(h.lines[0].map((s) => s[1]));
  assert.ok(colours.size >= 3, `keyword, name and number differ: ${[...colours].join(' ')}`);
  assert.ok(h.lines[1].some((s) => s[1] !== null), 'the comment is coloured');
  assert.equal(h.truncated, false);
});

test('highlight: same-coloured neighbours are merged into one span', async () => {
  const h = await highlightFile(write('a.txt', 'plain words with nothing to colour\n'));
  assert.equal(h.language, 'text');
  assert.equal(h.lines[0].length, 1);
});

test('highlight: a huge file is coloured from its start, in whole lines', async () => {
  const line = 'x = 1\n';
  const h = await highlightFile(write('big.py', line.repeat(Math.ceil((MAX_HIGHLIGHT_BYTES * 1.2) / line.length))));
  assert.equal(h.truncated, true);
  assert.ok(h.lines.every((l) => l.map((s) => s[0]).join('') === 'x = 1'), 'no half line at the cut');
});

test('highlight: relative paths and folders are refused', async () => {
  await assert.rejects(highlightFile('rel/a.ts'), /absolute/);
  await assert.rejects(highlightFile(os.tmpdir()), /Not a file/);
});

test('theme: absent or unknown is Light+, as for an app from before themes', () => {
  assert.equal(themeFor(undefined), 'light-plus');
  assert.equal(themeFor('solarized'), 'light-plus');
  assert.equal(themeFor(7), 'light-plus');
  assert.equal(themeFor('light-plus'), 'light-plus');
  assert.equal(themeFor('dark-vs'), 'dark-vs');
});

test('highlight: Dark (Visual Studio) gives VS Code dark_vs colours on its #1E1E1E', async () => {
  const file = write('b.ts', 'const answer = "hi"; // done\n');
  const h = await highlightFile(file, 'dark-vs');
  assert.equal(h.theme, 'dark-vs');
  assert.equal(h.bg.toLowerCase(), '#1e1e1e');
  assert.equal(h.fg.toLowerCase(), '#d4d4d4');
  const colour = (text: string) => h.lines[0].find((s) => s[0].includes(text))?.[1]?.toLowerCase();
  // dark_vs.json: storage.type #569cd6, string #ce9178, comment #6A9955.
  assert.equal(colour('const'), '#569cd6');
  assert.equal(colour('"hi"'), '#ce9178');
  assert.equal(colour('// done'), '#6a9955');
});

test('highlight: an unknown theme falls back to Light+ rather than failing', async () => {
  const h = await highlightFile(write('c.ts', 'const a = 1;\n'), 'no-such-theme');
  assert.equal(h.theme, 'light-plus');
  assert.equal(h.bg.toLowerCase(), '#ffffff');
});
