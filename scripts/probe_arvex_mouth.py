import bpy, json
from pathlib import Path
o = bpy.data.objects['Mouth']
o.data.shape_keys.animation_data_clear()
for m in o.modifiers:
    if m.type == 'ARMATURE': m.show_viewport = False
bevel = o.modifiers['Mouth_Soft_Bevel']
print('BEVEL', [(p.identifier, str(getattr(bevel,p.identifier))) for p in bevel.bl_rna.properties if p.type in ('FLOAT','BOOLEAN','ENUM','INT')])
report = {}
for fixed in (False, True):
    if fixed:
        import bmesh
        bm=bmesh.new(); bm.from_mesh(o.data)
        bm.edges.ensure_lookup_table()
        selected=[e.index for e in bm.edges if len(e.link_faces)==2 and e.calc_face_angle()>bevel.angle_limit]
        bm.free()
        att=o.data.attributes.get('bevel_weight_edge') or o.data.attributes.new('bevel_weight_edge','FLOAT','EDGE')
        for i,v in enumerate(att.data): v.value=1 if i in selected else 0
        bevel.limit_method = 'WEIGHT'
        bevel.use_clamp_overlap = False
        bevel.affect = 'EDGES'
    for k in o.data.shape_keys.key_blocks:
        for b in o.data.shape_keys.key_blocks: b.value=0
        if k.name != 'Basis': k.value = 1
        bpy.context.view_layer.update()
        mesh = bpy.data.meshes.new_from_object(o.evaluated_get(bpy.context.evaluated_depsgraph_get()), preserve_all_data_layers=True, depsgraph=bpy.context.evaluated_depsgraph_get())
        sig = (len(mesh.vertices),len(mesh.polygons),[list(p.vertices) for p in mesh.polygons])
        report[f'{fixed}:{k.name}'] = sig
        bpy.data.meshes.remove(mesh)
    for b in o.data.shape_keys.key_blocks: b.value=0
    o.data.shape_keys.key_blocks['mouth_smile'].value=1
    o.data.shape_keys.key_blocks['cheek_up'].value=1
    bpy.context.view_layer.update()
    mesh=bpy.data.meshes.new_from_object(o.evaluated_get(bpy.context.evaluated_depsgraph_get()))
    report[f'{fixed}:combo']=(len(mesh.vertices),len(mesh.polygons),[list(p.vertices) for p in mesh.polygons])
    bpy.data.meshes.remove(mesh)
out=Path(bpy.data.filepath).parents[2]/'.tools/v03b/mouth-probe.json'
out.write_text(json.dumps(report),encoding='utf-8')
for fixed in (False,True):
    base=report[f'{fixed}:Basis']
    print('MOUTH_RESULTS',fixed,[(k,v[:2],v==base) for k,v in report.items() if k.startswith(str(fixed))])
