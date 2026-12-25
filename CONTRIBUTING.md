# Contributing to csv-schema-inferrer

Thanks for your interest in contributing.

## Principles

1. **Zero runtime dependencies**: Everything uses Node.js 20+ built-ins only. Do not add entries to `dependencies`.
2. **Streaming first**: Parsers and profilers should process arbitrary file sizes without loading the full file into memory.
3. **Verify everything**: Every bug fix or new feature needs a deterministic test in `test/run.mjs`.

## Local Development

```bash
npm test
node bin/csv-schema-inferrer.mjs profile examples/messy-ecommerce-orders.csv
```

## Pull Requests

- Keep diffs focused on one problem.
- Run `npm test` before opening a PR and confirm all tests pass.
- Update `README.md` if you add or change CLI flags or exported APIs.
