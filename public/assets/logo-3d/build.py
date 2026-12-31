import bpy
import math
import mathutils

LOGO_SRC = r'C:/Users/natha/Projects/safronbeats/public/assets/safron-logo.png'
GLB_OUT  = r'C:/Users/natha/Projects/safronbeats/public/assets/logo-3d/safron-logo-3d.glb'
PNG_OUT  = r'C:/Users/natha/Projects/safronbeats/public/assets/logo-3d/safron-logo-3d.png'

bpy.ops.object.select_all(action='SELECT')
bpy.ops.object.delete(use_global=False)

scene = bpy.context.scene
scene.render.engine = 'BLENDER_EEVEE'
scene.render.film_transparent = True   # transparent PNG for socials
scene.render.resolution_x = 1200
scene.render.resolution_y = 1200
scene.render.filepath = PNG_OUT

# ---- materials ----
def simple_mat(name, color, rough=0.3, metallic=0.0):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    nt = m.node_tree.nodes
    nt.clear()
    bp = nt.new('ShaderNodeBsdfPrincipled')
    bp.inputs['Base Color'].default_value = (*color, 1.0)
    bp.inputs['Roughness'].default_value = rough
    bp.inputs['Metallic'].default_value = metallic
    out = nt.new('ShaderNodeOutputMaterial')
    m.node_tree.links.new(bp.outputs['BSDF'], out.inputs['Surface'])
    return m

black_mat = simple_mat("plate_black", (0.06, 0.06, 0.075), rough=0.28, metallic=0.35)
gold_mat  = simple_mat("frame_gold",  (0.86, 0.62, 0.12), rough=0.18, metallic=0.95)

# logo texture material (transparent PNG)
logo_img = bpy.data.images.load(LOGO_SRC)
logo_mat = bpy.data.materials.new("logo_texture")
logo_mat.use_nodes = True
nt = logo_mat.node_tree.nodes
nt.clear()
img_node = nt.new('ShaderNodeTexImage')
img_node.image = logo_img
img_node.interpolation = 'Linear'
bp = nt.new('ShaderNodeBsdfPrincipled')
bp.inputs['Roughness'].default_value = 0.5
out = nt.new('ShaderNodeOutputMaterial')
logo_mat.node_tree.links.new(img_node.outputs['Color'], bp.inputs['Base Color'])
logo_mat.node_tree.links.new(img_node.outputs['Alpha'], bp.inputs['Alpha'])
# emission = brand colors so the logo reads bright on dark plate
logo_mat.node_tree.links.new(img_node.outputs['Color'], bp.inputs['Emission Color'])
bp.inputs['Emission Strength'].default_value = 0.55
logo_mat.node_tree.links.new(bp.outputs['BSDF'], out.inputs['Surface'])
try:
    logo_mat.surface_render_method = 'BLEND'
except Exception:
    pass

# ---- gold backplate (slightly larger, makes a metal frame) ----
bpy.ops.mesh.primitive_cube_add(size=1)
frame = bpy.context.active_object
frame.name = 'frame_gold'
frame.scale = (4.15, 0.30, 1.18)     # x wide, y depth, z tall
frame.location = (0, 0.0, 0.05)
bpy.ops.object.modifier_add(type='BEVEL')
frame.modifiers['Bevel'].width = 0.10
frame.modifiers['Bevel'].segments = 3
frame.data.materials.append(gold_mat)

# ---- black plate in front ----
bpy.ops.mesh.primitive_cube_add(size=1)
plate = bpy.context.active_object
plate.name = 'plate_black'
plate.scale = (3.95, 0.22, 1.05)
plate.location = (0, -0.10, 0.05)
bpy.ops.object.modifier_add(type='BEVEL')
plate.modifiers['Bevel'].width = 0.07
plate.modifiers['Bevel'].segments = 3
plate.data.materials.append(black_mat)

# ---- logo plane on the front (transparent PNG) ----
bpy.ops.mesh.primitive_plane_add(size=1)
plane = bpy.context.active_object
plane.name = 'logo_plane'
plane.rotation_euler = (math.radians(90), 0, 0)   # face toward camera along -Y
plane.scale = (3.25, 0.84, 1.0)                    # matches logo aspect 3.88:1
plane.location = (0, -0.24, 0.05)
plane.data.materials.append(logo_mat)

# ---- lights ----
bpy.ops.object.light_add(type='AREA', radius=3.0, location=(3.5, -3.5, 3.5))
key = bpy.context.active_object
key.name = 'key_light'
key.data.energy = 1500
key.data.color = (1.0, 0.93, 0.82)

bpy.ops.object.light_add(type='AREA', radius=4.0, location=(-3.5, -2.5, 2.5))
fill = bpy.context.active_object
fill.name = 'fill_light'
fill.data.energy = 420
fill.data.color = (0.75, 0.82, 1.0)

# ---- camera: front 3/4 angle ----
import mathutils
bpy.ops.object.camera_add(location=(0.0, -5.5, 1.3))
cam = bpy.context.active_object
cam.name = 'camera'
cam.data.type = 'PERSP'
cam.data.lens = 32
plate_loc = bpy.data.objects['plate_black'].matrix_world.translation.copy()
direction = plate_loc - cam.location
cam.rotation_euler = direction.to_track_quat('-Z', 'Y').to_euler()
scene.camera = cam

# ---- export ----
bpy.ops.export_scene.gltf(filepath=GLB_OUT, export_format='GLB', use_selection=False)
print("EXPORTED:", GLB_OUT)
print("OBJECTS:", [o.name for o in scene.objects])
