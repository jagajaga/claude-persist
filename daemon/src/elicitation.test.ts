// An MCP server's form as a question card, and the card's answers as the form's content.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SKIP, elicitationContent, elicitationForm, elicitationUrlQuestion } from './elicitation.js';

const schema = {
  type: 'object',
  properties: {
    name: { type: 'string', title: 'Name', description: 'Who it is for', default: 'Ann' },
    age: { type: 'integer', title: 'Age' },
    ratio: { type: 'number' },
    ok: { type: 'boolean', title: 'Agree', default: true },
    plan: { type: 'string', title: 'Plan', oneOf: [{ const: 'p1', title: 'Basic' }, { const: 'p2', title: 'Pro' }], default: 'p2' },
    colour: { type: 'string', enum: ['r', 'g'] },
    tags: { type: 'array', title: 'Tags', items: { type: 'string', enum: ['a', 'b', 'c'] } },
  },
  required: ['name', 'age', 'ok', 'plan'],
};

test('every kind of field becomes a question, its choices as options', () => {
  const form = elicitationForm('Sign up', 'srv', schema)!;
  assert.deepEqual(
    form.questions.map((q) => [q.question, q.header, q.multiSelect ?? false, q.options.map((o) => (o.description ? `${o.label}*` : o.label))]),
    [
      ['Sign up\n\nName: Who it is for', 'srv', false, ['Ann*']],
      ['Age', 'Age', false, []],
      ['ratio (optional)', 'ratio', false, ['Skip*']],
      ['Agree', 'Agree', false, ['Yes*', 'No']],
      ['Plan', 'Plan', false, ['Basic', 'Pro*']],
      ['colour (optional)', 'colour', false, ['r', 'g', 'Skip*']],
      ['Tags (optional)', 'Tags', true, ['a', 'b', 'c', 'Skip*']],
    ],
  );
});

test('answers come back typed: numbers, booleans, enum values, lists; skipped ones left out', () => {
  const form = elicitationForm('Sign up', 'srv', schema)!;
  const q = form.questions.map((x) => x.question);
  const { content, missing } = elicitationContent(form, {
    [q[0]]: 'Bob',
    [q[1]]: '42',
    [q[2]]: SKIP,
    [q[3]]: 'No',
    [q[4]]: 'Pro',
    [q[5]]: 'g',
    [q[6]]: 'a, c',
  });
  assert.deepEqual(missing, []);
  assert.deepEqual(content, { name: 'Bob', age: 42, ok: false, plan: 'p2', colour: 'g', tags: ['a', 'c'] });
});

test('a required field unanswered, or answered with the wrong kind of thing, is missing', () => {
  const form = elicitationForm('', 'srv', schema)!;
  const q = form.questions.map((x) => x.question);
  assert.equal(q[0], 'Name: Who it is for');
  const { missing } = elicitationContent(form, { [q[0]]: 'Bob', [q[1]]: '4.5', [q[3]]: 'maybe', [q[4]]: 'Basic' });
  assert.deepEqual(missing, ['age', 'ok']);
});

test('no fields is no form; two fields with the same title still get questions of their own', () => {
  assert.equal(elicitationForm('May I?', 'srv', { type: 'object', properties: {} }), null);
  assert.equal(elicitationForm('May I?', 'srv', undefined), null);
  const twins = elicitationForm('', 's', { type: 'object', properties: { a: { type: 'string', title: 'X' }, b: { type: 'string', title: 'X' } }, required: ['a', 'b'] })!;
  assert.deepEqual(twins.questions.map((q) => q.question), ['X', 'X [b]']);
  assert.deepEqual(elicitationContent(twins, { X: '1', 'X [b]': '2' }).content, { a: '1', b: '2' });
});

test('a page to open is a one-tap card naming it', () => {
  const q = elicitationUrlQuestion('Sign in to Linear', 'linear', 'https://example.com/auth');
  assert.equal(q.question, 'Sign in to Linear\n\nOpen https://example.com/auth');
  assert.equal(q.header, 'linear');
  assert.equal(q.options.length, 1);
});
