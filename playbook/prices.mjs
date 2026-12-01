// Model prices, in US dollars per million tokens, used to estimate cost when a runtime reports tokens but not cost.
// People keep this file current; a change here is a pull request like any other rule change.
//
// An estimate is always marked "estimated", never passed off as reported. It ignores prompt-cache discounts and
// uses the standard (not batch, not fast) rate for ordinary prompt lengths, so it is an approximation. A model with
// no price here stays "unknown": no figure is guessed.
//
// If you run a CLI on a subscription rather than per-token billing, these are API-equivalent costs: what the same
// work would cost on the API, which is still the right number for comparing models.

export const prices = {
  version: '2026-12-01',

  // "default" means whatever model the CLI is configured to use. Point each alias at the model your setup runs,
  // or leave it null when the default is not known: those runs then stay unknown.
  aliases: {
    'codex:default': 'codex:gpt-6.2-sol', // the model set in this repository's Codex configuration
    'gemini:default': null,               // the Gemini CLI does not document a fixed default: pin a model with -m
  },

  models: {
    // Anthropic API pricing, as of 2026-11-03. Claude Code aliases resolve to the current models.
    'claude:haiku': { inPerMTok: 0.10, outPerMTok: 0.50, source: 'Claude Haiku 5.5, prompts up to 100K tokens' },
    'claude:sonnet': { inPerMTok: 2.00, outPerMTok: 10.00, source: 'Claude Sonnet 5.5' },
    'claude:opus': { inPerMTok: 4.00, outPerMTok: 20.00, source: 'Claude Opus 5.5' },

    // OpenAI API pricing (developers.openai.com/api/docs/pricing), standard tier, read 2026-12-01.
    'codex:gpt-6.2-sol': { inPerMTok: 2.00, outPerMTok: 10.00, source: 'gpt-6.2-sol, prompts up to 272K tokens' },

    // Google Gemini API pricing (aistudio.google.com/docs/pricing), standard paid tier, read 2026-12-01.
    'gemini:gemini-3.1-pro-preview': { inPerMTok: 2.00, outPerMTok: 12.00, source: 'Gemini 3.1 Pro Preview, prompts up to 200K tokens' },
    'gemini:gemini-3-flash-preview': { inPerMTok: 0.50, outPerMTok: 3.00, source: 'Gemini 3 Flash Preview, text input' },
  },
};
