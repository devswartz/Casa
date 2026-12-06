"""Child process for op cadquery. argv: script.py params.json out_dir tol ang_tol"""
import json
import sys
import traceback

script, pfile, out_dir, tol, ang = sys.argv[1:6]
try:
    import cadquery as cq
    params = json.load(open(pfile))
    shown = []
    g = {"__name__": "__cq_script__", "cq": cq, "PARAMS": params, "OUT_DIR": out_dir,
         "show_object": lambda o, *a, **k: shown.append(o), "debug": lambda *a, **k: None}
    exec(compile(open(script, encoding="utf-8").read(), script, "exec"), g)
    obj = g.get("result", g.get("RESULT"))
    if obj is None and shown:
        obj = shown[-1]
    if obj is None:
        print("NO_RESULT: the script must assign `result` (Workplane/Shape/Assembly) or call show_object()", file=sys.stderr)
        sys.exit(3)
    if isinstance(obj, cq.Assembly):
        obj = obj.toCompound()
    cq.exporters.export(obj, out_dir + "/part.step")
    cq.exporters.export(obj, out_dir + "/part.stl", tolerance=float(tol), angularTolerance=float(ang))
    shape = obj.val() if hasattr(obj, "val") else obj
    bb = shape.BoundingBox()
    json.dump({"volume": shape.Volume(), "area": shape.Area(), "bbox": [bb.xlen, bb.ylen, bb.zlen],
               "solids": len(shape.Solids()), "valid": bool(shape.isValid())}, open(out_dir + "/info.json", "w"))
except SystemExit:
    raise
except BaseException:
    traceback.print_exc()
    sys.exit(2)
