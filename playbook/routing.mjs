// Model routing. Agents ask for a class; this file maps each class to a model per runtime.
// Changing vendor means editing this file (or bakeoff/picks.json), and nothing else.
//
// Every model below is provisional until the first bake-off. null means "not chosen yet":
// the runtime's own default is used, and the bake-off is expected to set it.

// Which runtime runs which model family. baa: true means a business associate agreement is in place.
// null means unknown. Only providers with baa === true may receive patient data, and the generator refuses
// to build a route that breaks that rule.
export const providers = {
  anthropic: { runtime: 'claude', baa: null },
  openai: { runtime: 'codex', baa: null },
  google: { runtime: 'gemini', baa: null },
};

// Class to model, per runtime. Claude values are Claude Code model aliases.
export const classes = {
  cheap: { claude: 'haiku', codex: null, gemini: null },
  mid: { claude: 'sonnet', codex: null, gemini: null },
  strong: { claude: 'opus', codex: null, gemini: null },
};

// Data classes, from least to most sensitive.
export const dataClasses = ['synthetic', 'metadata', 'phi'];

// Per seat: the data it handles and the providers it may be routed to.
// Slice-1 seats never touch patient data: sandboxes hold synthetic records only.
export const seats = {
  'mission-control': { data: 'metadata', providers: ['anthropic'] },
  spend: { data: 'metadata', providers: ['anthropic', 'openai', 'google'] },
  'outcome-lead': { data: 'synthetic', providers: ['anthropic'] },
  spec: { data: 'synthetic', providers: ['anthropic', 'openai', 'google'] },
  eval: { data: 'synthetic', providers: ['anthropic', 'openai', 'google'] },
  plan: { data: 'synthetic', providers: ['anthropic', 'openai', 'google'] },
  'build-pod': { data: 'synthetic', providers: ['anthropic'] },
  implementer: { data: 'synthetic', providers: ['anthropic', 'openai', 'google'] },
  'verify-panel': { data: 'synthetic', providers: ['anthropic'] },
  judge: { data: 'synthetic', providers: ['anthropic', 'openai', 'google'] },
  ship: { data: 'metadata', providers: ['anthropic'] },
};

// The lowest class a seat may use for each risk tier. A seat's own class wins if it is higher.
export const riskFloor = { low: null, medium: 'mid', high: 'strong' };

// The rank of each class, used to apply the floor.
export const classRank = { cheap: 0, mid: 1, strong: 2 };
