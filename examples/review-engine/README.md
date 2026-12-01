# Review engine

A small rules engine that the bake-off uses as its practice service. Each bake-off task asks a model to change `engine.js`, then runs a hidden test and this folder's own tests against the result.

```bash
node --test engine.test.js
```
