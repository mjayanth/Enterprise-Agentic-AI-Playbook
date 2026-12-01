// Model prices, in US dollars per million tokens, used to estimate cost when a runtime reports tokens but not cost.
// People keep this file current; a change here is a pull request like any other rule change.
//
// An estimate is always marked "estimated", never passed off as reported. It ignores prompt-cache discounts,
// so it usually overstates cost slightly. A model with no price here stays "unknown": no figure is guessed.
// Prices for providers marked null must be filled in from that provider's own pricing page before their runs
// can be estimated.

export const prices = {
  version: '2026-12-01',
  models: {
    // Claude Code aliases resolve to the current models. Source: Anthropic API pricing, as of 2026-11-03.
    'claude:haiku': { inPerMTok: 0.10, outPerMTok: 0.50, source: 'Claude Haiku 5.5, prompts up to 100K tokens' },
    'claude:sonnet': { inPerMTok: 2.00, outPerMTok: 10.00, source: 'Claude Sonnet 5.5' },
    'claude:opus': { inPerMTok: 4.00, outPerMTok: 20.00, source: 'Claude Opus 5.5' },
    // Fill these from the provider's pricing page, with the date you checked.
    'codex:default': null,
    'gemini:default': null,
  },
};
