const test = require('node:test');
const assert = require('node:assert');
const E = require('./engine.js');

const rules = [
  { id: 'A', type: 'min', field: 'age', value: 18 },
  { id: 'B', type: 'oneOf', field: 'plan', values: ['basic', 'plus'] },
  { id: 'C', type: 'present', field: 'signedAt' },
];

test('approves when every rule passes', () => {
  const r = E.evaluate(rules, { age: 30, plan: 'plus', signedAt: '2026-01-02' });
  assert.strictEqual(r.decision, 'approve');
  assert.deepStrictEqual(r.results.map((x) => x.status), ['pass', 'pass', 'pass']);
});

test('a failed rule escalates', () => {
  assert.strictEqual(E.evaluate(rules, { age: 16, plan: 'plus', signedAt: 'x' }).decision, 'escalate');
});

test('a missing field escalates and is marked missing', () => {
  const r = E.evaluate(rules, { age: 30, plan: 'plus' });
  assert.strictEqual(r.decision, 'escalate');
  assert.strictEqual(r.results[2].status, 'missing');
});

test('an unknown rule type throws', () => {
  assert.throws(() => E.evaluate([{ id: 'X', type: 'nope', field: 'a' }], {}));
});

test('inputsOf lists each field once, in order', () => {
  assert.deepStrictEqual(E.inputsOf([...rules, { id: 'D', type: 'max', field: 'age', value: 99 }]), ['age', 'plan', 'signedAt']);
});

test('overrideBudget keeps the untouched share above the threshold', () => {
  assert.strictEqual(E.overrideBudget(250, 0.98), 4);
  assert.strictEqual(E.overrideBudget(1000, 0.99), 9);
  assert.strictEqual(E.overrideBudget(10, 0.5), 4);
});

test('a second opinion can only make the outcome more cautious', () => {
  const ok = { decision: 'approve' };
  assert.strictEqual(E.combine({ decision: 'escalate' }, 'fine'), 'escalate');
  assert.strictEqual(E.combine(ok, 'concern'), 'escalate');
  assert.strictEqual(E.combine(ok, 'fine'), 'approve');
  assert.strictEqual(E.combine(ok, null), 'hold');
});
