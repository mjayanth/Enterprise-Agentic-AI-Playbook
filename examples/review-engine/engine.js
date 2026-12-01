// A small rules engine, used as the bake-off's practice service.
// It checks a request against a list of rules and decides whether to approve it or escalate it to a person.
// Works in Node (require) and in a browser (window.Engine).
(function (root) {
  var ENGINE_VERSION = '1.0.0';

  // Each rule type reads one field of the request and returns pass, fail or missing.
  var checks = {
    min: function (rule, req) {
      var v = req[rule.field];
      if (v === undefined || v === null || v === '') return 'missing';
      return Number(v) >= rule.value ? 'pass' : 'fail';
    },
    max: function (rule, req) {
      var v = req[rule.field];
      if (v === undefined || v === null || v === '') return 'missing';
      return Number(v) <= rule.value ? 'pass' : 'fail';
    },
    oneOf: function (rule, req) {
      var v = req[rule.field];
      if (v === undefined || v === null || v === '') return 'missing';
      return rule.values.indexOf(v) !== -1 ? 'pass' : 'fail';
    },
    present: function (rule, req) {
      var v = req[rule.field];
      return v === undefined || v === null || v === '' ? 'missing' : 'pass';
    },
  };

  // The fields a set of rules reads, in order, without repeats.
  function inputsOf(rules) {
    var seen = [];
    rules.forEach(function (r) { if (seen.indexOf(r.field) === -1) seen.push(r.field); });
    return seen;
  }

  // Approve only when every rule passes. A failed or missing rule escalates to a person.
  function evaluate(rules, req) {
    var results = rules.map(function (r) {
      var check = checks[r.type];
      if (!check) throw new Error('Unknown rule type: ' + r.type);
      return { id: r.id, status: check(r, req) };
    });
    var blocked = results.some(function (x) { return x.status !== 'pass'; });
    return { decision: blocked ? 'escalate' : 'approve', results: results, version: ENGINE_VERSION };
  }

  // How many of n decisions may be overridden by hand while the share left untouched
  // stays above threshold.
  function overrideBudget(n, threshold) {
    var k = 0;
    while (k < n && (n - (k + 1)) / n > threshold + 1e-12) k++;
    return k;
  }

  // Folds a second opinion into the rules decision. The second opinion can only make the
  // outcome more cautious: it never turns an escalation into an approval, and a missing
  // opinion holds the request.
  function combine(result, opinion) {
    if (result.decision === 'escalate') return 'escalate';
    if (opinion === undefined || opinion === null) return 'hold';
    return opinion === 'concern' ? 'escalate' : 'approve';
  }

  var api = { evaluate: evaluate, overrideBudget: overrideBudget, inputsOf: inputsOf, combine: combine, ruleTypes: Object.keys(checks), version: ENGINE_VERSION };
  root.Engine = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
