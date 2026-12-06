"""spar3d adapter: ops image_to_asset, edit_points, health, script. Shared logic in candidates/_lib/stab3d.py."""
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "candidates", "_lib"))
import genlib  # noqa: E402
import stab3d  # noqa: E402

COMMIT = "fdc311b16809e6a8adc2f5a3407ebb3db1a95bd1"
OPS = {"image_to_asset": lambda r, p, c: stab3d.image_to_asset("spar3d", r, p, c),
       "health": lambda r, p, c: stab3d.health("spar3d", r, p, c),
       "script": lambda r, p, c: genlib.script_op(r, c)}
OPS["edit_points"] = lambda r, p, c: stab3d.image_to_asset("spar3d", r, p, c)  # same op with a points input

if __name__ == "__main__":
    genlib.run(HERE, OPS, version_pkgs=("torch", "transformers", "texture_baker", "uv_unwrapper", "trimesh", "rembg"),
               extra_versions={"engine_commit": COMMIT})
