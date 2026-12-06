# Image & 3D harness: dev quickstart

Architecture and contracts: [`docs/image-3d-harness.md`](../../docs/image-3d-harness.md).
Probe of the target machine: [`docs/ops/homepc-harness-probe.md`](../../docs/ops/homepc-harness-probe.md).

This directory is the harness code, delivered by the homepc runner's own
checkout (`C:\casa-runner\scripts\harness`). Nothing binary lives here: venvs,
weights, Blender and outputs go to `C:\harness` on homepc (see `.gitignore`).

## Contents (WP0)

- `schemas/*.schema.json`: JSON Schema draft 2020-12 for every contract (engine, step-request/response,
  job, manifest, validation, capabilities, workflow, models, asset, HTTP API bodies). `schemas/examples/`
  has one valid example each (`api.<def>.json` validates against `api.schema.json#/$defs/<def>`).
- `engines/_common/hx.py`: stdlib-only adapter helper (`read_request`, `progress`, `write_response`, `versions`, `fail`).
- `models.json`: model catalogue skeleton (`sha256`/`size` are null until installed).

## Run the tests (CT105 or any Linux box, no GPU)

```
cd scripts/harness
uv venv .venv && uv pip install -p .venv/bin/python -r requirements-dev.txt   # or: python3 -m venv .venv && .venv/bin/pip install -r requirements-dev.txt
timeout 300 .venv/bin/python -m pytest -q tests
```

casa's own `npm test` only globs `test/*.test.mjs` and `tsc` only compiles `src/`, so none of this is picked up by them.
