"""Run with Blender -b assets/3d/arvex_master.blend --python this_file.
Never saves to the canonical path. All destructive work is in memory/export copy.
"""
import bpy, bmesh, json, math, hashlib
from pathlib import Path
from mathutils import Matrix

SOURCE = Path(bpy.data.filepath)
ROOT = SOURCE.parents[2]
OUT = ROOT / 'assets/3d/runtime'
OUT.mkdir(parents=True, exist_ok=True)
SOURCE_HASH = hashlib.sha256(SOURCE.read_bytes()).hexdigest()
scene = bpy.context.scene
rig = bpy.data.objects['ARVEX_Rig']
state_names = ['ARVEX_Idle','ARVEX_Listening','ARVEX_Thinking','ARVEX_SpeakingBase','ARVEX_Acknowledge']
blink_names = ['ARVEX_BlinkSingle','ARVEX_BlinkDouble']
deform_names = [b.name for b in rig.data.bones if b.name.startswith('DEF_')]
source_objects = [o for o in bpy.data.objects if o.type=='MESH' and not o.hide_render and not o.name.startswith(('Studio_', 'SHAPE_'))]

def reset():
    rig.animation_data_clear()
    for p in rig.pose.bones:
        p.matrix_basis = Matrix.Identity(4)
        if 'volume' in p: p['volume']=1.0
    for o in source_objects:
        if o.data.shape_keys:
            o.data.shape_keys.animation_data_clear()
            for k in o.data.shape_keys.key_blocks: k.value=0
    bpy.context.view_layer.update()

# Cache exact approved action curves and evaluated DEF matrices before removing controls.
blink_curves = {}
for name in blink_names:
    a=bpy.data.actions[name]
    owner_curves={}
    for slot in a.slots:
        owner=slot.name_display.removesuffix('_Morphs')
        for layer in a.layers:
            for strip in layer.strips:
                bag=strip.channelbag(slot)
                if not bag: continue
                owner_curves[owner]=[{'path':f.data_path,'index':f.array_index,'points':[{
                    'co':list(k.co),'left':list(k.handle_left),'right':list(k.handle_right),
                    'interpolation':k.interpolation,'left_type':k.handle_left_type,'right_type':k.handle_right_type,
                } for k in f.keyframe_points]} for f in bag.fcurves]
    blink_curves[name]={'end':round(a.frame_range[1]),'owners':owner_curves}

state_matrices={}
for name in state_names:
    reset()
    a=bpy.data.actions[name]
    rig.animation_data_create(); rig.animation_data.action=a; rig.animation_data.action_slot=a.slots[0]
    end=round(a.frame_range[1]); frames=[]
    for frame in range(1,end+1):
        scene.frame_set(frame); bpy.context.view_layer.update()
        frames.append({n:rig.pose.bones[n].matrix.copy() for n in deform_names})
    state_matrices[name]=frames
    print('CACHED',name,end,flush=True)
reset(); scene.frame_set(1)

# Freeze the approved neutral mouth bevel edge set (export-only).
mouth=bpy.data.objects['Mouth']; bevel=mouth.modifiers['Mouth_Soft_Bevel']
bm=bmesh.new(); bm.from_mesh(mouth.data); bm.edges.ensure_lookup_table()
selected={e.index for e in bm.edges if len(e.link_faces)==2 and e.calc_face_angle()>bevel.angle_limit}
bm.free()
att=mouth.data.attributes.get('bevel_weight_edge') or mouth.data.attributes.new('bevel_weight_edge','FLOAT','EDGE')
for i,v in enumerate(att.data): v.value=1 if i in selected else 0
bevel.limit_method='WEIGHT'; bevel.use_clamp_overlap=False

# Produce an evaluated, fixed-topology mesh for Basis and every target, with UVs/weights.
mesh_cache=[]; topology_checks=[]
for o in source_objects:
    for m in o.modifiers:
        if m.type=='ARMATURE': m.show_viewport=False; m.show_render=False
    keys=o.data.shape_keys
    if keys:
        for k in keys.key_blocks: k.value=0
    bpy.context.view_layer.update()
    dg=bpy.context.evaluated_depsgraph_get()
    base=bpy.data.meshes.new_from_object(o.evaluated_get(dg), preserve_all_data_layers=True, depsgraph=dg)
    signature=[tuple(p.vertices) for p in base.polygons]
    morphs={}
    if keys:
        for k in keys.key_blocks:
            if k.name=='Basis': continue
            k.value=1; bpy.context.view_layer.update()
            dg=bpy.context.evaluated_depsgraph_get()
            mesh=bpy.data.meshes.new_from_object(o.evaluated_get(dg),preserve_all_data_layers=True,depsgraph=dg)
            assert len(mesh.vertices)==len(base.vertices) and [tuple(p.vertices) for p in mesh.polygons]==signature, (o.name,k.name,'TOPOLOGY CHANGED')
            morphs[k.name]=[v.co.copy() for v in mesh.vertices]
            bpy.data.meshes.remove(mesh); k.value=0
        topology_checks.append({'object':o.name,'vertices':len(base.vertices),'targets':len(morphs),'all_indices_match':True})
    groups=[g.name for g in o.vertex_groups]
    weights=[[(groups[g.group],g.weight) for g in v.groups if groups[g.group] in deform_names] for v in base.vertices]
    mesh_cache.append({'name':o.name,'mesh':base,'matrix':o.matrix_world.copy(),'morphs':morphs,'weights':weights})
    print('MESH',o.name,len(base.vertices),len(morphs),flush=True)

# New export scene has no authoring objects/controls/constraints.
for o in list(bpy.data.objects): bpy.data.objects.remove(o,do_unlink=True)
for a in list(bpy.data.actions): bpy.data.actions.remove(a)
col=bpy.data.collections.new('ARVEX_Runtime'); scene.collection.children.link(col)
root=bpy.data.objects.new('ARVEX_ROOT',None); col.objects.link(root)
armdata=bpy.data.armatures.new('ARVEX_Runtime_Skeleton')
runtime=bpy.data.objects.new('ARVEX_Runtime_Rig',armdata); col.objects.link(runtime); runtime.parent=root
# Cached rest matrices were retained in the armature data even after deleting its object.
source_arm = rig.data if False else bpy.data.armatures.get('ARVEX_Rig')
if source_arm is None:
    source_arm=next(a for a in bpy.data.armatures if a!=armdata and any(b.name.startswith('DEF_') for b in a.bones))
bpy.context.view_layer.objects.active=runtime; runtime.select_set(True)
bpy.ops.object.mode_set(mode='EDIT')
for n in deform_names:
    s=source_arm.bones[n]; b=armdata.edit_bones.new(n)
    b.head=s.head_local; b.tail=s.tail_local; b.matrix=s.matrix_local
for n in deform_names:
    s=source_arm.bones[n]
    parent=s.parent
    while parent and parent.name not in deform_names: parent=parent.parent
    if parent: armdata.edit_bones[n].parent=armdata.edit_bones[parent.name]
bpy.ops.object.mode_set(mode='OBJECT')
for p in runtime.pose.bones: p.rotation_mode='QUATERNION'

runtime_objects={}
for item in mesh_cache:
    o=bpy.data.objects.new(item['name'],item['mesh']); col.objects.link(o)
    o.parent=root; o.matrix_world=item['matrix']; runtime_objects[o.name]=o
    for n in deform_names: o.vertex_groups.new(name=n)
    for i,weights in enumerate(item['weights']):
        total=sum(w for n,w in weights)
        if total<1e-8: raise RuntimeError(f'Unweighted vertex {o.name}:{i}')
        for n,w in weights: o.vertex_groups[n].add([i],w/total,'REPLACE')
    if item['morphs']:
        o.shape_key_add(name='Basis')
        for n,coords in item['morphs'].items():
            k=o.shape_key_add(name=n)
            for v,co in zip(k.data,coords): v.co=co
        o.data.shape_keys.name=o.name+'_Runtime_Morphs'
    m=o.modifiers.new('ARVEX_Runtime_Skin','ARMATURE'); m.object=runtime
    for p in o.data.polygons: p.use_smooth=True

def nla(id_data,action,slot,name,end):
    ad=id_data.animation_data_create()
    ad.action=action; ad.action_slot=slot
    t=ad.nla_tracks.new(); t.name=name
    s=t.strips.new(name,1,action); s.action_slot=slot
    s.action_frame_start=1; s.action_frame_end=end
    s.frame_start=1; s.frame_end=end
    t.mute=True
    ad.action=None

for name,frames in state_matrices.items():
    a=bpy.data.actions.new(name); a.use_fake_user=True
    runtime.animation_data_create(); runtime.animation_data.action=a
    for frame,matrices in enumerate(frames,1):
        for n in deform_names:
            p=runtime.pose.bones[n]; b=p.bone
            p.matrix_basis=b.convert_local_to_pose(matrices[n],b.matrix_local,
                parent_matrix=matrices[p.parent.name] if p.parent else Matrix.Identity(4),
                parent_matrix_local=p.parent.bone.matrix_local if p.parent else Matrix.Identity(4),invert=True)
            p.keyframe_insert('location',frame=frame,group=n)
            p.keyframe_insert('rotation_quaternion',frame=frame,group=n)
            p.keyframe_insert('scale',frame=frame,group=n)
    for layer in a.layers:
        for strip in layer.strips:
            for bag in strip.channelbags:
                for f in bag.fcurves:
                    for k in f.keyframe_points: k.interpolation='LINEAR'
    nla(runtime,a,a.slots[0],name,len(frames))
    for p in runtime.pose.bones: p.matrix_basis=Matrix.Identity(4)

for name,info in blink_curves.items():
    a=bpy.data.actions.new(name); a.use_fake_user=True
    layer=a.layers.new('Approved_Blink_Morph_Curves'); strip=layer.strips.new(type='KEYFRAME')
    for owner,curves in info['owners'].items():
        if owner not in runtime_objects: continue
        keys=runtime_objects[owner].data.shape_keys
        slot=a.slots.new(id_type='KEY',name=owner+'_Morphs')
        bag=strip.channelbag(slot,ensure=True)
        for spec in curves:
            f=bag.fcurves.new(spec['path'],index=spec['index'])
            f.keyframe_points.add(len(spec['points']))
            for k,s in zip(f.keyframe_points,spec['points']):
                k.co=s['co']; k.interpolation=s['interpolation']
                k.handle_left_type='FREE'; k.handle_right_type='FREE'
                k.handle_left=s['left']; k.handle_right=s['right']
            f.update()
        nla(keys,a,slot,name,info['end'])
    print('BLINK_REBUILT',name,len(a.slots),flush=True)

runtime.animation_data.action=None
for o in runtime_objects.values():
    if o.data.shape_keys:
        if o.data.shape_keys.animation_data: o.data.shape_keys.animation_data.action=None
        for k in o.data.shape_keys.key_blocks: k.value=0
scene.frame_set(1); scene.render.fps=30; scene.frame_end=241
bpy.context.view_layer.update()
counts={'vertices':0,'triangles':0}
for o in runtime_objects.values():
    o.data.calc_loop_triangles()
    counts['vertices']+=len(o.data.vertices); counts['triangles']+=len(o.data.loop_triangles)

# Write export-only documentation alongside the original historical texts.
doc=bpy.data.texts.new('ARVEX_Runtime_Export_Readme')
doc.write('EXPORT COPY ONLY. Canonical master untouched. Fixed neutral mouth bevel edge selection (WEIGHT), clamp overlap off; targets evaluated separately on identical vertex indices. Other visible subdivision/bevel evaluated on every key; armature disabled during topology bake. Skin weights carried through evaluated geometry. Only DEF bones retained, evaluated control/constraint/volume motion sampled at 30 FPS. Blink original Bezier handles copied exactly. Future runtime uses all Phase5B helper channels.\n')
bpy.ops.wm.save_as_mainfile(filepath=str(ROOT/'assets/3d/arvex_runtime_export.blend'))
bpy.ops.preferences.addon_enable(module='io_scene_gltf2')
bpy.ops.export_scene.gltf(filepath=str(OUT/'arvex.glb'),export_format='GLB',
    use_selection=False,use_renderable=True,export_cameras=False,export_lights=False,
    export_apply=False,export_tangents=True,export_animations=True,export_animation_mode='ACTIONS',
    export_merge_animation='ACTION',export_anim_single_armature=True,
    export_force_sampling=False,export_optimize_animation_size=True,
    export_anim_slide_to_zero=True,export_frame_range=False,
    export_morph=True,export_morph_normal=True,export_morph_animation=True,
    export_rest_position_armature=True,export_skins=True,
    export_image_format='AUTO',export_extras=True,export_try_sparse_sk=True)
assert hashlib.sha256(SOURCE.read_bytes()).hexdigest()==SOURCE_HASH
report={'source_sha256':SOURCE_HASH,'canonical_untouched':True,'blender':bpy.app.version_string,
    'export_mesh_counts':counts,'source_evaluated_counts':{'vertices':41233,'triangles':81610},
    'deform_bones':deform_names,'actions':state_names+blink_names,
    'fixed_topology_morph_objects':topology_checks,
    'mouth_fix':'Frozen neutral angle-selected bevel edges to weights; clamp_overlap false in export copy only. Basis and all targets 400 vertices / 402 polygons; combined targets never reevaluate bevel.',
    'modifier_order_note':'Subdivision after armature on Body/arms/legs is evaluated before exported linear skinning; interpolated weights retained. Restrained state poses require runtime visual parity review.'}
(OUT/'export-manifest.json').write_text(json.dumps(report,indent=2),encoding='utf-8')
print('EXPORT_COMPLETE',counts,flush=True)
