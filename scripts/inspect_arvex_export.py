import bpy, json
from pathlib import Path

root = Path(bpy.data.filepath).parents[2]
rig = bpy.data.objects['ARVEX_Rig']
report = {
    'objects': [{
        'name': o.name, 'type': o.type, 'parent': o.parent.name if o.parent else None,
        'hidden': o.hide_render, 'matrix': [list(r) for r in o.matrix_world],
        'vertices': len(o.data.vertices) if o.type == 'MESH' else None,
        'modifiers': [(m.name, m.type, m.show_viewport) for m in o.modifiers],
        'keys': list(o.data.shape_keys.key_blocks.keys()) if o.type == 'MESH' and o.data.shape_keys else [],
    } for o in bpy.data.objects],
    'bones': [{'name': b.name, 'parent': b.parent.name if b.parent else None, 'deform': b.use_deform} for b in rig.data.bones],
    'actions': [{'name': a.name, 'range': list(a.frame_range), 'slots': [(s.identifier, s.target_id_type) for s in a.slots]} for a in bpy.data.actions],
    'materials': [{'name': m.name, 'nodes': [(n.name,n.type) for n in m.node_tree.nodes]} for m in bpy.data.materials if m.use_nodes],
}
bpy.ops.preferences.addon_enable(module='io_scene_gltf2')
report['export_properties'] = {p.identifier: {'type': p.type, 'default': str(getattr(p, 'default', None)), 'enum': [i.identifier for i in p.enum_items] if p.type == 'ENUM' else []} for p in bpy.ops.export_scene.gltf.get_rna_type().properties}
out = root / '.tools' / 'v03b'
out.mkdir(exist_ok=True)
(out / 'inspection.json').write_text(json.dumps(report, indent=2), encoding='utf-8')
print('INSPECTION_DONE', out)
