# geometry engine (WP2)

CPU-only harness engine (docs/image-3d-harness.md §2.4). Entry: `adapter.py <request.json>` (stdlib `hx` helper).
Ops live in `ops/<op>.py` (`run(ctx) -> (outputs, metrics)`), params schemas in `ops/<op>.schema.json`,
validation profiles in `profiles/*.json` (`generic`, `print.fdm_0.4`, `print.resin`, `game.prop`, `game.character`).

Dev: `uv sync --frozen --extra meshopt` then `timeout 900 uv run pytest -q tests`.
Windows (homepc): `uv sync --frozen` (no `meshopt` extra: meshoptimizer ships no Windows wheel, `decimate`
falls back to pymeshlab quadric edge collapse).

Conventions
- Mesh files are in their *declared unit*; the engine tags the unit it writes (PLY header comment, GLB
  `asset.extras.hx_units`, 3MF native). STL/OBJ carry none -> `units.assumed:true` unless `units` is passed.
- Ops write `ply` (no UVs) or `glb` (UVs) by default; `format` overrides. `scale_to` outputs mm.
- Kinds produced: `mesh/<fmt>`, `cad/step`, `validation/json`, `thickness/json`, `image/png`.
- Wall thickness method (validate/thickness_map): see `ops/_analysis.py::wall_thickness`.
