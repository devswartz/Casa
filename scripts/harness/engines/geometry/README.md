# geometry engine (WP2)

CPU-only harness engine (docs/image-3d-harness.md §2.4). Entry: `adapter.py <request.json>` (stdlib `hx` helper).
Ops live in `ops/<op>.py` (`run(ctx) -> (outputs, metrics)`), params schemas in `ops/<op>.schema.json`,
validation profiles in `profiles/*.json` (`generic`, `print.fdm_0.4`, `print.resin`, `game.prop`, `game.character`).

Dev: `uv sync --frozen --extra meshopt` then `timeout 900 uv run pytest -q tests`.
Windows (homepc): `uv sync --frozen` (no `meshopt` extra: meshoptimizer ships no Windows wheel).

Decimation (`decimate`, `lods`): `backend:"auto"` sends meshes **with UVs** to pymeshlab's texture-aware quadric
(`meshing_decimation_quadric_edge_collapse_with_texture`, backend `pymeshlab_tex`) on every OS: seams become
wedge UVs, geometry welds across them, and UVs + the material/texture survive. Meshes without UVs use
meshoptimizer when installed, else pymeshlab quadric. (meshoptimizer's attribute-aware simplify binding is
broken in 0.2.30a0, so it only ever ran position-only with locked seams.)

Export gate (`export`): optional input `report` (a validation report) + `require_pass`. With `require_pass` the
op refuses (`bad_input`, nothing written, failed checks named) unless `report.pass` is true; every output's
`meta.validated` carries the report's verdict. `print.*` workflows wire `require_pass` to `!allow_invalid`.

Collision (`collision`): hull + CoACD parts. CoACD is slow on dense meshes (326 s on a small plate on homepc), so it
runs on a quadric-decimated proxy (`proxy_tris`, default 2000) with `sample_resolution` 1000, `mcts_iterations` 100,
`max_ch_vertex` 64, in a child process killed after `timeout_s` (default 60): the step then succeeds with a warning and
the convex hull as the single part (`metrics.coacd.timed_out`). `threshold` (0.05), `max_convex_hull` (16) and
`resolution` (50) are unchanged. All are params of the op and of `game.asset` / `game.character` (`coacd_*`).
Measured on CT105 (8 threads), 13k-tri noisy mug: 31 s with CoACD defaults on the full mesh, 4 s now; plate 18 s -> 14 s.

Validate counts `counts.components` on position-welded geometry (UV seam splits do not make bodies); the UV-space island
count is `counts.uv_islands` (also `uv.islands`).

Conventions
- Mesh files are in their *declared unit*; the engine tags the unit it writes (PLY header comment, GLB
  `asset.extras.hx_units`, 3MF native). STL/OBJ carry none -> `units.assumed:true` unless `units` is passed.
- Ops write `ply` (no UVs) or `glb` (UVs) by default; `format` overrides. `scale_to` outputs mm.
- Kinds produced: `mesh/<fmt>`, `cad/step`, `validation/json`, `thickness/json`, `image/png`.
- `metrics.seconds` is `{run}` (the §2.3 shape the daemon reads).
- Wall thickness method (validate/thickness_map): see `ops/_analysis.py::wall_thickness`.
