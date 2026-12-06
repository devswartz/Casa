# homepc harness: 3D generators (WP5)

Done 2026-12-06 by workers `d769364d` (started; ran out of budget) and `3b69b595` (finished), through a casa
session on the `homepc` runner (user `devsw`, non-admin, nothing elevated, no GUI, no security/power changes).
Design: `docs/image-3d-harness.md` §2.4–2.5, §8, §12. Toolchain: `homepc-harness-toolchain.md`.

Code: `scripts/harness/engines/{hunyuan3d21,sf3d,spar3d}`, `scripts/harness/engines/candidates/{triposg,hunyuan3d2mini,_lib}`,
`scripts/harness/workflows/3d.*`. Tests (CT105, no GPU):
`cd scripts/harness && timeout 600 .venv/bin/python -m pytest -q engines/hunyuan3d21/tests tests/test_schemas.py`.

<!-- FILLED BELOW -->
