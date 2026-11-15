"""Quick re-export of the prepared noncanonical export copy, without rebaking master."""
import bpy
from pathlib import Path
root=Path(bpy.data.filepath).parents[2]
bpy.ops.preferences.addon_enable(module='io_scene_gltf2')
bpy.ops.export_scene.gltf(filepath=str(root/'assets/3d/runtime/arvex.glb'),export_format='GLB',
    use_renderable=True,export_cameras=False,export_lights=False,
    export_apply=False,export_tangents=True,export_animations=True,export_animation_mode='ACTIONS',
    export_merge_animation='ACTION',export_anim_single_armature=True,
    export_force_sampling=False,export_optimize_animation_size=True,
    export_anim_slide_to_zero=True,export_frame_range=False,
    export_morph=True,export_morph_normal=True,export_morph_animation=True,
    export_rest_position_armature=True,export_skins=True,
    export_image_format='AUTO',export_extras=True,export_try_sparse_sk=True)
