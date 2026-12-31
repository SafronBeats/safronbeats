import bpy
exec(open(r'C:/Users/natha/Projects/safronbeats/public/assets/logo-3d/build.py').read())
bpy.ops.render.render(write_still=True)
print("RENDER_DONE")
