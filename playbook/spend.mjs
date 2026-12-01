// Spend policy. People set these numbers; agents never raise them.
// null means "not set yet". With no budget, allocation still runs but every projection is flagged.

export const budgets = {
  perOutcomeUsd: 5,         // default ceiling for one outcome, all seats and retries included. Set by the builder on 2026-12-01.
  perTeamMonthUsd: {},      // e.g. { operations: 400, growth: 250 }
  owner: 'Set by the builder with stakeholders, in the prioritization pipeline.',
};

export const policy = {
  passBar: 0.9,             // a model must reach this pass rate on the seat's bake-off to be chosen
  retryAllowance: 0.25,     // projections add this share for retries and escalations
  bestOfN: 3,               // attempts when several cheap tries beat one strong try
};
