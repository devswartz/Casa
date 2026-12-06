# Run as a separate Blender process: can Eevee render headless here? (It may abort the process, hence the child.)
import os, sys
import bpy
out = sys.argv[sys.argv.index("--") + 1]
bpy.ops.wm.read_factory_settings(use_empty=True)
s = bpy.context.scene
s.render.engine = "BLENDER_EEVEE"
s.render.resolution_x = s.render.resolution_y = 32
s.render.resolution_percentage = 100
s.render.filepath = out
bpy.ops.mesh.primitive_cube_add()
cam = bpy.data.objects.new("c", bpy.data.cameras.new("c"))
s.collection.objects.link(cam)
cam.location = (4, -4, 3)
cam.rotation_euler = (1.1, 0, 0.8)
s.camera = cam
bpy.ops.render.render(write_still=True)
print("EEVEE_OK" if os.path.isfile(out) else "EEVEE_NOFILE")
