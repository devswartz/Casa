"""Mesh I/O, units and shared plumbing for the geometry ops.

Units model
-----------
A mesh file's coordinates are in the file's *declared unit* (mm/cm/m/in). Where it comes
from (first match wins): the op's ``units`` param (explicit -> not assumed), the unit
embedded in the file (3MF ``unit`` attribute, GLB ``asset.extras.hx_units`` or PLY header
``comment hx_units <u>`` that this engine writes), glTF's spec unit (metres, but *assumed*:
a generator's GLB is not really known to be metres), else ``mm`` *assumed* (STL/OBJ/PLY).
"""
import hashlib
import json
import os
import struct

import numpy as np
import trimesh

UNIT_MM = {"mm": 1.0, "cm": 10.0, "m": 1000.0, "in": 25.4}
MESH_EXTS = (".stl", ".ply", ".obj", ".glb", ".gltf", ".3mf", ".off")


class OpError(Exception):
    """Raised by ops; the adapter turns it into hx.fail(code, msg)."""

    def __init__(self, code, msg, detail=None):
        super().__init__(msg)
        self.code, self.msg, self.detail = code, msg, detail


class Ctx:
    """What an op receives: params, inputs, dirs, plus a warnings list and progress hook."""

    def __init__(self, req, progress=None):
        self.req = req
        self.params = req.get("params") or {}
        self.inputs = req.get("inputs") or {}
        d = req.get("dirs") or {}
        self.work, self.out, self.previews = d.get("work"), d.get("out"), d.get("previews")
        self.seed = req.get("seed")
        self.warnings = []
        self.progress = progress or (lambda f, m="": None)
        for p in (self.out, self.previews, self.work):
            if p:
                os.makedirs(p, exist_ok=True)

    def need(self, name):
        v = self.inputs.get(name)
        if isinstance(v, list):
            v = v[0] if v else None
        if not v:
            raise OpError("bad_input", "missing input %r" % name)
        if not os.path.isfile(v):
            raise OpError("bad_input", "input %r not found: %s" % (name, v))
        return v

    def param(self, name, default=None):
        v = self.params.get(name)
        return default if v is None else v

    def outpath(self, name):
        return os.path.join(self.out, name)


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def check_units(u):
    if u is not None and u not in UNIT_MM:
        raise OpError("bad_input", "units must be one of %s, got %r" % (sorted(UNIT_MM), u))
    return u


# ---------------------------------------------------------------- GLB / PLY unit tags
def _glb_read_json(path):
    with open(path, "rb") as f:
        head = f.read(20)
        if head[:4] != b"glTF":
            return None
        clen, ctype = struct.unpack("<II", head[12:20])
        return json.loads(f.read(clen))


def _glb_set_units(path, units):
    with open(path, "rb") as f:
        data = f.read()
    ver, total = struct.unpack("<II", data[4:12])
    clen, ctype = struct.unpack("<II", data[12:20])
    j = json.loads(data[20:20 + clen])
    j.setdefault("asset", {}).setdefault("extras", {})["hx_units"] = units
    js = json.dumps(j, separators=(",", ":")).encode()
    js += b" " * ((4 - len(js) % 4) % 4)
    rest = data[20 + clen:]
    out = b"glTF" + struct.pack("<II", ver, 12 + 8 + len(js) + len(rest)) + struct.pack("<II", len(js), ctype) + js + rest
    with open(path, "wb") as f:
        f.write(out)


def _ply_units(path):
    with open(path, "rb") as f:
        head = f.read(2048)
    for line in head.split(b"end_header")[0].splitlines():
        if line.startswith(b"comment hx_units "):
            return line.split()[-1].decode()
    return None


def _ply_set_units(path, units):
    with open(path, "rb") as f:
        data = f.read()
    i = data.index(b"\n", data.index(b"format")) + 1
    data = data[:i] + b"comment hx_units " + units.encode() + b"\n" + data[i:]
    with open(path, "wb") as f:
        f.write(data)


# ---------------------------------------------------------------- 3MF via lib3mf
def _lib3mf():
    try:
        import lib3mf
        return lib3mf
    except Exception:  # pragma: no cover - wheels missing
        return None


_3MF_UNITS = {"mm": "MilliMeter", "cm": "CentiMeter", "m": "Meter", "in": "Inch"}


def read_3mf(path):
    """-> (trimesh.Trimesh, unit name). All mesh objects, build transforms applied."""
    lib = _lib3mf()
    if lib is None:
        m = trimesh.load(path, force="mesh", process=False)
        return m, None
    w = lib.Wrapper()
    model = w.CreateModel()
    model.QueryReader("3mf").ReadFromFile(path)
    unit_enum = model.GetUnit()
    unit = next((k for k, v in _3MF_UNITS.items() if getattr(lib.ModelUnit, v) == unit_enum), None)
    meshes = []
    items = model.GetBuildItems()
    while items.MoveNext():
        it = items.GetCurrent()
        obj = it.GetObjectResource()
        if not obj.IsMeshObject():
            continue
        mo = model.GetMeshObjectByID(obj.GetResourceID())
        v = np.array([[p.Coordinates[0], p.Coordinates[1], p.Coordinates[2]] for p in mo.GetVertices()], float)
        f = np.array([[t.Indices[0], t.Indices[1], t.Indices[2]] for t in mo.GetTriangleIndices()], np.int64)
        if len(v) == 0:
            continue
        mesh = trimesh.Trimesh(v, f, process=False)
        if it.HasObjectTransform():
            t = it.GetObjectTransform()
            # 3MF transform is row-vector convention: p' = p * M ; Fields[row][col], row 3 = translation
            T = np.eye(4)
            for r in range(4):
                for c in range(3):
                    T[c, r] = t.Fields[r][c]
            mesh.apply_transform(T)
        meshes.append(mesh)
    if not meshes:
        raise OpError("bad_input", "3MF contains no mesh objects: %s" % path)
    return (meshes[0] if len(meshes) == 1 else trimesh.util.concatenate(meshes)), unit


def write_3mf(mesh, path, units="mm", name="part"):
    lib = _lib3mf()
    if lib is None:  # fallback documented in the report
        mesh.export(path, file_type="3mf")
        return "trimesh"
    w = lib.Wrapper()
    model = w.CreateModel()
    model.SetUnit(getattr(lib.ModelUnit, _3MF_UNITS[units]))
    mo = model.AddMeshObject()
    mo.SetName(name)
    verts = []
    for p in np.asarray(mesh.vertices, float):
        pos = lib.Position()
        pos.Coordinates[0], pos.Coordinates[1], pos.Coordinates[2] = float(p[0]), float(p[1]), float(p[2])
        verts.append(pos)
    tris = []
    for f in np.asarray(mesh.faces):
        t = lib.Triangle()
        t.Indices[0], t.Indices[1], t.Indices[2] = int(f[0]), int(f[1]), int(f[2])
        tris.append(t)
    mo.SetGeometry(verts, tris)
    model.AddBuildItem(mo, w.GetIdentityTransform())
    model.QueryWriter("3mf").WriteToFile(path)
    return "lib3mf"


# ---------------------------------------------------------------- generic load / save
class Loaded:
    def __init__(self, mesh, units, assumed, path, fmt):
        self.mesh, self.units, self.assumed, self.path, self.fmt = mesh, units, assumed, path, fmt

    @property
    def scale_to_mm(self):
        return UNIT_MM[self.units]


def load_mesh(path, units=None, merge=True):
    """Load any supported mesh as a single Trimesh with ``process=False`` semantics.

    ``merge`` welds vertices with identical positions (needed for STL triangle soup) but never
    removes faces. Meshes carrying UVs are left unmerged (merging would alter UV seams) unless
    ``merge='force'``."""
    check_units(units)
    ext = os.path.splitext(path)[1].lower()
    embedded = None
    if ext == ".3mf":
        mesh, embedded = read_3mf(path)
    elif ext in (".glb", ".gltf"):
        j = _glb_read_json(path) if ext == ".glb" else None
        embedded = (((j or {}).get("asset") or {}).get("extras") or {}).get("hx_units")
        obj = trimesh.load(path, process=False)
        mesh = obj.to_geometry() if isinstance(obj, trimesh.Scene) and hasattr(obj, "to_geometry") else obj
        if isinstance(mesh, trimesh.Scene):
            mesh = mesh.dump(concatenate=True)
    elif ext in MESH_EXTS:
        if ext == ".ply":
            embedded = _ply_units(path)
        try:
            mesh = trimesh.load(path, process=False, force="mesh")
        except Exception as e:
            raise OpError("bad_input", "cannot read mesh %s: %s" % (path, e))
    else:
        raise OpError("bad_input", "unsupported mesh format %r (supported %s)" % (ext, ", ".join(MESH_EXTS)))
    if not isinstance(mesh, trimesh.Trimesh) or len(mesh.faces) == 0:
        raise OpError("bad_input", "no triangle mesh in %s" % path)
    has_uv = getattr(mesh.visual, "uv", None) is not None
    if merge == "force" or (merge and not has_uv):
        mesh.merge_vertices(merge_tex=True, merge_norm=True)
    if units:
        u, assumed = units, False
    elif embedded in UNIT_MM:
        u, assumed = embedded, False
    elif ext in (".glb", ".gltf"):
        u, assumed = "m", True
    else:
        u, assumed = "mm", True
    return Loaded(mesh, u, assumed, path, ext.lstrip("."))


def default_fmt(loaded_or_mesh):
    m = loaded_or_mesh.mesh if isinstance(loaded_or_mesh, Loaded) else loaded_or_mesh
    return "glb" if getattr(m.visual, "uv", None) is not None else "ply"


def save_mesh(mesh, path, units="mm"):
    """Write by extension and tag the unit where the format can carry one."""
    ext = os.path.splitext(path)[1].lower()
    if ext == ".3mf":
        write_3mf(mesh, path, units)
    elif ext == ".glb":
        mesh.export(path, file_type="glb")
        _glb_set_units(path, units)
    elif ext == ".ply":
        mesh.export(path, file_type="ply")
        _ply_set_units(path, units)
    elif ext in (".stl", ".obj", ".off"):
        mesh.export(path, file_type=ext[1:])
    else:
        raise OpError("bad_input", "cannot write format %r" % ext)
    return path


def mesh_output(ctx, mesh, name, units, fmt=None, extra_meta=None):
    """Save ``mesh`` as <name>.<fmt> in ctx.out and return the response output dict."""
    fmt = (fmt or ctx.param("format") or default_fmt(mesh)).lower().lstrip(".")
    path = ctx.outpath("%s.%s" % (name, fmt))
    save_mesh(mesh, path, units)
    meta = {"tris": int(len(mesh.faces)), "vertices": int(len(mesh.vertices)), "units": units}
    meta.update(extra_meta or {})
    return {"name": name, "path": os.path.abspath(path), "kind": "mesh/" + fmt, "meta": meta}
