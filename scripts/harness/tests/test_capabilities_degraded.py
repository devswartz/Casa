"""Capabilities show optional-backend degradation (engine.json `backends` vs installed.json `backends`):
the geometry engine on a PC where Windows App Control blocks PyMeshLab plugins (homepc)."""
import json
import os

from conftest import assert_valid

APP_CONTROL = "PyMeshLab plugins blocked by Windows App Control on this PC (filter_clean, filter_create, io_gltf)"


def _install_geometry(h, backends=None, drop_backends=False):
    e = h.d.reg.get("geometry")
    assert e is not None, "geometry engine missing from the registry"
    os.makedirs(e.install_dir, exist_ok=True)
    info = {"engine": "geometry", "python": "/usr/bin/python3", "lock_sha256": e.lock_sha256(),
            "health": {"ok": True, "error": None}}
    if not drop_backends:
        info["backends"] = backends
    with open(os.path.join(e.install_dir, "installed.json"), "w") as f:
        json.dump(info, f)
    h.d.caps.invalidate()
    return e


def _caps(h):
    s, caps = h.c.get("/v1/capabilities")
    assert s == 200
    assert_valid("capabilities", caps)
    return caps, next(x for x in caps["engines"] if x["id"] == "geometry")


def _partial_record():
    clean = ["meshing_merge_close_vertices", "meshing_remove_duplicate_faces", "meshing_remove_duplicate_vertices",
             "meshing_remove_null_faces", "meshing_remove_unreferenced_vertices", "meshing_repair_non_manifold_edges",
             "meshing_repair_non_manifold_vertices"]
    return {"pymeshlab": {"status": "partial", "reason": APP_CONTROL, "missing_filters": clean,
                          "blocked_plugins": [{"plugin": p, "file": p + ".dll", "app_control": True,
                                               "error": "An Application Control policy has blocked this file"}
                                              for p in ("filter_clean", "filter_create", "io_gltf")],
                          "loaded_plugins": ["filter_meshing", "filter_select", "io_base"],
                          "runtime_plugins": ["filter_meshing", "filter_select", "io_base"],
                          "probed_at": "2026-12-06T15:00:00+0000"},
            "fast_simplification": {"status": "ok", "reason": None}}


def test_partial_pymeshlab_marks_only_affected_ops(harness):
    _install_geometry(harness, _partial_record())
    caps, g = _caps(harness)
    assert g["installed"] and g["healthy"]
    assert g["degraded"] is True
    # filter_clean blocked: repair's clean-up filters are missing; decimate/validate/collision filters load.
    # script is degraded whenever pymeshlab is not fully ok (only the loaded plugins are importable).
    assert g["degraded_ops"] == ["repair", "script"]
    assert "Windows App Control" in g["degraded_reason"]
    assert g["backends"]["pymeshlab"]["status"] == "partial"
    assert g["backends"]["pymeshlab"]["blocked_plugins"] == ["filter_clean", "filter_create", "io_gltf"]
    rep = g["ops"]["repair"]
    assert rep["degraded"] is True and "trimesh" in rep["fallback"] and "manifold3d" in rep["fallback"]
    assert APP_CONTROL in rep["degraded_reason"] and "meshing_remove_duplicate_faces" in rep["degraded_reason"]
    for op in ("decimate", "lods", "validate", "collision", "transform", "export"):
        assert "degraded" not in g["ops"][op], op


def test_blocked_pymeshlab_marks_every_pymeshlab_op(harness):
    rec = {"pymeshlab": {"status": "blocked", "reason": "PyMeshLab core blocked by Windows App Control on this PC "
                         "(OSError: An Application Control policy has blocked this file)", "missing_filters": [],
                         "blocked_plugins": []}}
    _install_geometry(harness, rec)
    caps, g = _caps(harness)
    assert g["degraded"] and g["degraded_ops"] == ["collision", "decimate", "lods", "repair", "script", "validate"]
    assert "fast_simplification" in g["ops"]["decimate"]["fallback"]
    assert "Windows App Control" in g["ops"]["validate"]["degraded_reason"]
    assert "degraded" not in g["ops"]["cadquery"]


def test_unprobed_install_is_degraded_with_the_way_out(harness):
    _install_geometry(harness, drop_backends=True)
    caps, g = _caps(harness)
    assert g["degraded"] and g["backends"]["pymeshlab"]["status"] == "unprobed"
    assert "probe_backends" in g["ops"]["repair"]["degraded_reason"]


def test_ok_record_is_not_degraded_and_other_engines_say_false(harness):
    _install_geometry(harness, {"pymeshlab": {"status": "ok", "reason": None, "missing_filters": [],
                                              "blocked_plugins": []}})
    caps, g = _caps(harness)
    assert g["degraded"] is False and g["degraded_ops"] == [] and g["backends"]["pymeshlab"]["status"] == "ok"
    assert all("degraded" not in od for od in g["ops"].values())
    fake = next(x for x in caps["engines"] if x["id"] == "fake")
    assert fake["degraded"] is False and "backends" not in fake


def test_record_rewritten_without_install_shows_live(harness):
    """health probe_backends rewrites installed.json in a plain job step (no install, no invalidate)."""
    e = _install_geometry(harness, {"pymeshlab": {"status": "ok", "reason": None}})
    assert _caps(harness)[1]["degraded"] is False
    p = os.path.join(e.install_dir, "installed.json")
    info = json.load(open(p))
    info["backends"] = _partial_record()
    json.dump(info, open(p, "w"))
    assert _caps(harness)[1]["degraded_ops"] == ["repair", "script"]
