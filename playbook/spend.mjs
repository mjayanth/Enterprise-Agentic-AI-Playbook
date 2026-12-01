// Spend policy. People set these numbers; agents never raise them.

export const budgets = {
  // The model budget for one outcome: every seat and every retry, in model tokens only.
  // Sandbox compute, CI minutes and people's time are recorded and shown beside it, not inside it.
  perOutcomeUsd: 5,         // set by the builder on 2026-12-01
  perTeamMonthUsd: {},      // e.g. { operations: 400, growth: 250 }
  owner: 'Set by the builder with stakeholders, in the prioritization pipeline.',
};

export const policy = {
  passBar: 0.9,             // a model's 95% lower bound on the seat's bake-off must reach this to be chosen
  minTasks: 10,             // fewer bake-off tasks than this is inconclusive: no winner, no pick
  maxInvalidShare: 0.1,     // more infrastructure failures than this share of runs makes a bake-off inconclusive
  retryK: 3,                // most tries for a retry strategy, stopping at the first that passes the repo's tests
  reviewRounds: 1.3,        // expected review rounds for seats that are re-run when the Verify panel returns FAIL
};
