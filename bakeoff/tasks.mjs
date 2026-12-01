// Bake-off tasks. Each runs against a fresh copy of the practice service in examples/review-engine.
// Point `repo` at your own service to rank models on your own work.
// The hidden test is written into the copy only after the model has finished, so the model never sees it.
// `solution` is used only by the fixture adapter, to test the harness without calling a model.

const T1_TEST = `const test = require('node:test');
const assert = require('node:assert');
const E = require('./engine.js');
test('valid input keeps its result', () => { assert.strictEqual(E.overrideBudget(250, 0.98), 4); assert.strictEqual(E.overrideBudget(1000, 0.99), 9); });
test('n must be a positive integer', () => { assert.throws(() => E.overrideBudget(0, 0.98), RangeError); assert.throws(() => E.overrideBudget(2.5, 0.98), RangeError); });
test('threshold must be strictly between 0 and 1', () => { assert.throws(() => E.overrideBudget(250, 1), RangeError); assert.throws(() => E.overrideBudget(250, 0), RangeError); });
`;

const T2_TEST = `const test = require('node:test');
const assert = require('node:assert');
const E = require('./engine.js');
test('approve', () => { assert.strictEqual(E.summarize({ decision: 'approve', results: [{ id: 'A', status: 'pass' }] }), 'approve: no blocking rules'); });
test('escalate lists blocking ids in order', () => {
  assert.strictEqual(E.summarize({ decision: 'escalate', results: [{ id: 'A', status: 'fail' }, { id: 'B', status: 'pass' }, { id: 'C', status: 'missing' }] }), 'escalate: 2 blocking rule(s): A, C');
});
`;

export const tasks = [
  {
    id: 'T1-budget-validation',
    seat: 'implementer',
    repo: 'examples/review-engine',
    prompt: 'In engine.js, make Engine.overrideBudget(n, threshold) throw a RangeError when n is not a positive integer, or when threshold is not strictly between 0 and 1. Keep its current results for valid input. Change only engine.js. Do not add or change tests.',
    hiddenTest: T1_TEST,
    regression: ['node', '--test', 'engine.test.js'],
    allowedFiles: ['engine.js'],
    solution: (src) => src.replace(
      'function overrideBudget(n, threshold) {\n',
      "function overrideBudget(n, threshold) {\n    if (!Number.isInteger(n) || n < 1) throw new RangeError('n must be a positive integer');\n    if (!(threshold > 0 && threshold < 1)) throw new RangeError('threshold must be between 0 and 1');\n",
    ),
  },
  {
    id: 'T2-summarize',
    seat: 'implementer',
    repo: 'examples/review-engine',
    prompt: 'Add Engine.summarize(result) to engine.js and export it on the Engine object. Given the object Engine.evaluate returns, return "approve: no blocking rules" when decision is "approve". Otherwise return "escalate: N blocking rule(s): " followed by the ids of the results whose status is "fail" or "missing", in order, joined by ", ". Change only engine.js. Do not add or change tests.',
    hiddenTest: T2_TEST,
    regression: ['node', '--test', 'engine.test.js'],
    allowedFiles: ['engine.js'],
    solution: (src) => src
      .replace(
        '  var api = {',
        "  function summarize(result) {\n    if (result.decision === 'approve') return 'approve: no blocking rules';\n    var ids = result.results.filter(function (x) { return x.status === 'fail' || x.status === 'missing'; }).map(function (x) { return x.id; });\n    return 'escalate: ' + ids.length + ' blocking rule(s): ' + ids.join(', ');\n  }\n\n  var api = {",
      )
      .replace('combine: combine,', 'combine: combine, summarize: summarize,'),
  },
];
