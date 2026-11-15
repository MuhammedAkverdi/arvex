"""Build ARVEX v0.3A Phase 1 base character in Blender.

This script intentionally stops at a production-oriented neutral base model:
no armature, animation, shape keys, visemes, export, or application integration.
It is safe to run from Blender's background mode and produces the canonical
assets/3d/arvex_master.blend plus eight approval renders.
"""

import bpy
import bmesh
import json
import math
import os
import random
from math import cos, sin, pi

from mathutils import Matrix, Vector


ROOT_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
ASSET_DIR = os.path.join(ROOT_DIR, "assets", "3d")
PREVIEW_DIR = os.path.join(ASSET_DIR, "previews")
BLEND_PATH = os.path.join(ASSET_DIR, "arvex_master.blend")


def rgb(hex_value):
    value = hex_value.lstrip("#")
    return tuple(int(value[i : i + 2], 16) / 255.0 for i in (0, 2, 4)) + (1.0,)


def set_input(node, name, value):
    socket = node.inputs.get(name)
    if socket is not None:
        socket.default_value = value


def create_material(name, base_color, roughness=0.4, metallic=0.0, specular=0.45):
    material = bpy.data.materials.new(name)
    material.use_nodes = True
    nodes = material.node_tree.nodes
    nodes.clear()
    output = nodes.new("ShaderNodeOutputMaterial")
    shader = nodes.new("ShaderNodeBsdfPrincipled")
    set_input(shader, "Base Color", base_color)
    set_input(shader, "Roughness", roughness)
    set_input(shader, "Metallic", metallic)
    set_input(shader, "Specular IOR Level", specular)
    material.node_tree.links.new(shader.outputs[0], output.inputs[0])
    return material


def create_body_material():
    material = bpy.data.materials.new("MAT_Body_Strawberry")
    material.use_nodes = True
    nodes = material.node_tree.nodes
    links = material.node_tree.links
    nodes.clear()
    output = nodes.new("ShaderNodeOutputMaterial")
    shader = nodes.new("ShaderNodeBsdfPrincipled")
    noise = nodes.new("ShaderNodeTexNoise")
    ramp = nodes.new("ShaderNodeValToRGB")
    mix = nodes.new("ShaderNodeMixRGB")
    noise.inputs["Scale"].default_value = 4.2
    noise.inputs["Detail"].default_value = 2.0
    noise.inputs["Roughness"].default_value = 0.58
    ramp.color_ramp.elements[0].color = rgb("#5E0D14")
    ramp.color_ramp.elements[1].color = rgb("#D52A24")
    mix.blend_type = "MULTIPLY"
    mix.inputs[0].default_value = 0.22
    mix.inputs[1].default_value = rgb("#A6191F")
    links.new(noise.outputs["Fac"], ramp.inputs[0])
    links.new(ramp.outputs["Color"], mix.inputs[2])
    links.new(mix.outputs[0], shader.inputs["Base Color"])
    set_input(shader, "Roughness", 0.34)
    set_input(shader, "Specular IOR Level", 0.42)
    set_input(shader, "Subsurface Weight", 0.025)
    links.new(shader.outputs[0], output.inputs[0])
    return material


def create_leaf_material():
    material = bpy.data.materials.new("MAT_Leaf_Crown")
    material.use_nodes = True
    nodes = material.node_tree.nodes
    links = material.node_tree.links
    nodes.clear()
    output = nodes.new("ShaderNodeOutputMaterial")
    shader = nodes.new("ShaderNodeBsdfPrincipled")
    noise = nodes.new("ShaderNodeTexNoise")
    ramp = nodes.new("ShaderNodeValToRGB")
    noise.inputs["Scale"].default_value = 3.5
    noise.inputs["Detail"].default_value = 3.0
    ramp.color_ramp.elements[0].color = rgb("#123510")
    ramp.color_ramp.elements[1].color = rgb("#4E7C1F")
    links.new(noise.outputs["Fac"], ramp.inputs[0])
    links.new(ramp.outputs["Color"], shader.inputs["Base Color"])
    set_input(shader, "Roughness", 0.55)
    set_input(shader, "Specular IOR Level", 0.26)
    set_input(shader, "Subsurface Weight", 0.02)
    links.new(shader.outputs[0], output.inputs[0])
    return material


def create_seed_material():
    material = bpy.data.materials.new("MAT_Seeds_Warm_Beige")
    material.use_nodes = True
    nodes = material.node_tree.nodes
    links = material.node_tree.links
    nodes.clear()
    output = nodes.new("ShaderNodeOutputMaterial")
    shader = nodes.new("ShaderNodeBsdfPrincipled")
    noise = nodes.new("ShaderNodeTexNoise")
    ramp = nodes.new("ShaderNodeValToRGB")
    noise.inputs["Scale"].default_value = 5.0
    noise.inputs["Detail"].default_value = 1.5
    ramp.color_ramp.elements[0].color = rgb("#A96C1E")
    ramp.color_ramp.elements[1].color = rgb("#E8BF5B")
    links.new(noise.outputs["Fac"], ramp.inputs[0])
    links.new(ramp.outputs["Color"], shader.inputs["Base Color"])
    set_input(shader, "Roughness", 0.38)
    set_input(shader, "Specular IOR Level", 0.32)
    links.new(shader.outputs[0], output.inputs[0])
    return material


def create_eye_material():
    return create_material("MAT_Eye_Sclera_Cream", rgb("#E8E1D1"), roughness=0.19, specular=0.55)


def create_iris_material():
    material = bpy.data.materials.new("MAT_Iris_Olive")
    material.use_nodes = True
    nodes = material.node_tree.nodes
    links = material.node_tree.links
    nodes.clear()
    output = nodes.new("ShaderNodeOutputMaterial")
    shader = nodes.new("ShaderNodeBsdfPrincipled")
    noise = nodes.new("ShaderNodeTexNoise")
    ramp = nodes.new("ShaderNodeValToRGB")
    noise.inputs["Scale"].default_value = 7.0
    noise.inputs["Detail"].default_value = 2.0
    ramp.color_ramp.elements[0].color = rgb("#172009")
    ramp.color_ramp.elements[1].color = rgb("#667A26")
    links.new(noise.outputs["Fac"], ramp.inputs[0])
    links.new(ramp.outputs["Color"], shader.inputs["Base Color"])
    set_input(shader, "Roughness", 0.23)
    set_input(shader, "Specular IOR Level", 0.48)
    links.new(shader.outputs[0], output.inputs[0])
    return material


def ensure_collection(name, parent=None):
    collection = bpy.data.collections.get(name) or bpy.data.collections.new(name)
    if collection.name not in {child.name for child in (parent.children if parent else bpy.context.scene.collection.children)}:
        (parent.children if parent else bpy.context.scene.collection.children).link(collection)
    return collection


def make_empty(name, collection, parent=None, location=(0.0, 0.0, 0.0)):
    obj = bpy.data.objects.new(name, None)
    obj.empty_display_type = "PLAIN_AXES"
    obj.empty_display_size = 0.18
    obj.location = location
    (collection or bpy.context.scene.collection).objects.link(obj)
    if parent:
        obj.parent = parent
    return obj


def finalize_mesh(mesh):
    mesh.validate(verbose=False)
    mesh.update(calc_edges=True)
    bm = bmesh.new()
    try:
        bm.from_mesh(mesh)
        bmesh.ops.recalc_face_normals(bm, faces=list(bm.faces))
        bm.to_mesh(mesh)
    finally:
        bm.free()
    mesh.update(calc_edges=True)


def make_mesh_object(name, vertices, faces, material, collection, parent=None, custom=None):
    mesh = bpy.data.meshes.new(name + "__MESH")
    mesh.from_pydata(vertices, [], faces)
    finalize_mesh(mesh)
    obj = bpy.data.objects.new(name, mesh)
    collection.objects.link(obj)
    if material:
        mesh.materials.append(material)
    if parent:
        obj.parent = parent
    if custom:
        for key, value in custom.items():
            obj[key] = value
    for polygon in mesh.polygons:
        polygon.use_smooth = True
    return obj


def add_subdivision(obj, name, level=1):
    modifier = obj.modifiers.new(name, "SUBSURF")
    modifier.subdivision_type = "CATMULL_CLARK"
    modifier.levels = level
    modifier.render_levels = level
    modifier.show_viewport = True
    modifier.show_render = True
    return modifier


def make_body(collection, material, root):
    profile = [
        (0.86, 0.24, 0.22),
        (0.98, 0.43, 0.36),
        (1.18, 0.68, 0.54),
        (1.48, 0.91, 0.71),
        (1.86, 1.08, 0.83),
        (2.28, 1.17, 0.90),
        (2.67, 1.19, 0.92),
        (3.02, 1.10, 0.86),
        (3.30, 0.95, 0.75),
        (3.51, 0.76, 0.61),
        (3.64, 0.49, 0.40),
    ]
    sides = 64
    vertices = []
    faces = []
    for z, rx, ry in profile:
        for index in range(sides):
            angle = 2.0 * pi * index / sides
            vertices.append((rx * cos(angle), ry * sin(angle), z))
    for ring in range(len(profile) - 1):
        current = ring * sides
        following = (ring + 1) * sides
        for index in range(sides):
            nxt = (index + 1) % sides
            faces.append((current + index, current + nxt, following + nxt, following + index))
    bottom_center = len(vertices)
    vertices.append((0.0, 0.0, profile[0][0] - 0.025))
    top_center = len(vertices)
    vertices.append((0.0, 0.0, profile[-1][0] + 0.025))
    for index in range(sides):
        nxt = (index + 1) % sides
        faces.append((bottom_center, index, nxt))
        top_ring = (len(profile) - 1) * sides
        faces.append((top_center, top_ring + nxt, top_ring + index))
    obj = make_mesh_object(
        "Body",
        vertices,
        faces,
        material,
        collection,
        root,
        custom={
            "role": "primary symmetric strawberry mass",
            "topology": "64-sided concentric quad rings with non-deforming cap poles",
            "future_face_ready": True,
        },
    )
    add_subdivision(obj, "Body_Subdivision", level=2)
    return obj, profile


def append_uv_ellipsoid(vertices, faces, center, scale, rotation=None, segments=24, rings=12):
    center = Vector(center)
    rotation = rotation or Matrix.Identity(3)
    top_index = len(vertices)
    vertices.append(tuple(center + rotation @ Vector((0.0, 0.0, scale[2]))))
    ring_starts = []
    for ring in range(1, rings):
        phi = pi * ring / rings
        start = len(vertices)
        ring_starts.append(start)
        for segment in range(segments):
            theta = 2.0 * pi * segment / segments
            local = Vector((scale[0] * sin(phi) * cos(theta), scale[1] * sin(phi) * sin(theta), scale[2] * cos(phi)))
            vertices.append(tuple(center + rotation @ local))
    bottom_index = len(vertices)
    vertices.append(tuple(center + rotation @ Vector((0.0, 0.0, -scale[2]))))
    for segment in range(segments):
        nxt = (segment + 1) % segments
        faces.append((top_index, ring_starts[0] + segment, ring_starts[0] + nxt))
    for row in range(len(ring_starts) - 1):
        current = ring_starts[row]
        following = ring_starts[row + 1]
        for segment in range(segments):
            nxt = (segment + 1) % segments
            faces.append((current + segment, following + segment, following + nxt, current + nxt))
    last = ring_starts[-1]
    for segment in range(segments):
        nxt = (segment + 1) % segments
        faces.append((last + segment, bottom_index, last + nxt))


def make_ellipsoid(name, location, scale, material, collection, parent=None, segments=24, rings=12, custom=None):
    vertices = []
    faces = []
    append_uv_ellipsoid(vertices, faces, (0.0, 0.0, 0.0), scale, segments=segments, rings=rings)
    return make_mesh_object(name, vertices, faces, material, collection, parent, custom=custom).copy()


def make_ellipsoid_object(name, location, scale, material, collection, parent=None, segments=24, rings=12, custom=None):
    vertices = []
    faces = []
    append_uv_ellipsoid(vertices, faces, (0.0, 0.0, 0.0), scale, segments=segments, rings=rings)
    obj = make_mesh_object(name, vertices, faces, material, collection, parent, custom=custom)
    obj.location = location
    return obj


def make_tube(name, points, radii, sides, material, collection, parent=None, custom=None):
    points = [Vector(point) for point in points]
    origin = points[0].copy()
    vertices = []
    faces = []
    rings = []
    for index, point in enumerate(points):
        if index == 0:
            tangent = (points[1] - points[0]).normalized()
        elif index == len(points) - 1:
            tangent = (points[-1] - points[-2]).normalized()
        else:
            tangent = (points[index + 1] - points[index - 1]).normalized()
        reference = Vector((0.0, 0.0, 1.0))
        if abs(tangent.dot(reference)) > 0.92:
            reference = Vector((0.0, 1.0, 0.0))
        basis_a = tangent.cross(reference).normalized()
        basis_b = tangent.cross(basis_a).normalized()
        ring = []
        for segment in range(sides):
            angle = 2.0 * pi * segment / sides
            vertex = point + radii[index] * (basis_a * cos(angle) + basis_b * sin(angle))
            ring.append(len(vertices))
            vertices.append(tuple(vertex - origin))
        rings.append(ring)
    for row in range(len(rings) - 1):
        for segment in range(sides):
            nxt = (segment + 1) % sides
            faces.append((rings[row][segment], rings[row + 1][segment], rings[row + 1][nxt], rings[row][nxt]))
    start_cap = len(vertices)
    vertices.append(tuple(points[0] - origin))
    end_cap = len(vertices)
    vertices.append(tuple(points[-1] - origin))
    for segment in range(sides):
        nxt = (segment + 1) % sides
        faces.append((start_cap, rings[0][nxt], rings[0][segment]))
        faces.append((end_cap, rings[-1][segment], rings[-1][nxt]))
    obj = make_mesh_object(name, vertices, faces, material, collection, parent, custom=custom)
    obj.location = origin
    return obj


def make_hand(name, location, side_sign, material, collection, parent):
    vertices = []
    faces = []
    append_uv_ellipsoid(vertices, faces, (0.0, 0.0, 0.0), (0.20, 0.16, 0.22), segments=18, rings=9)
    append_uv_ellipsoid(vertices, faces, (0.14 * side_sign, -0.035, 0.035), (0.11, 0.14, 0.13), segments=14, rings=7)
    append_uv_ellipsoid(vertices, faces, (-0.065 * side_sign, -0.01, 0.16), (0.09, 0.13, 0.12), segments=14, rings=7)
    append_uv_ellipsoid(vertices, faces, (0.045 * side_sign, -0.01, 0.18), (0.085, 0.13, 0.12), segments=14, rings=7)
    obj = make_mesh_object(
        name,
        vertices,
        faces,
        material,
        collection,
        parent,
        custom={"role": "stylized mitten hand", "future_gesture_ready": True},
    )
    obj.location = location
    return obj


def make_leaf(name, angle, length, width, tilt, material, collection, parent):
    base = Vector((0.0, 0.0, 3.58)) + Vector((cos(angle), sin(angle), 0.0)) * 0.035
    radial = Vector((cos(angle), sin(angle), 0.0))
    side = Vector((-sin(angle), cos(angle), 0.0))
    forward = radial * cos(tilt) + Vector((0.0, 0.0, sin(tilt)))
    rows = 10
    columns = 7
    vertices = []
    faces = []

    def center_at(v):
        return base + forward * (length * v) + Vector((0.0, 0.0, -0.08 * v * v))

    def point_at(v, u, top):
        half_width = width * max(0.03, sin(pi * v) ** 0.70) * (1.0 - 0.14 * v)
        ridge = 0.048 * (1.0 - abs(u)) + 0.012 * sin(pi * v)
        point = center_at(v) + side * (half_width * u) + Vector((0.0, 0.0, ridge))
        return point + Vector((0.0, 0.0, 0.028 if top else -0.028))

    top_rows = []
    bottom_rows = []
    for row in range(rows):
        v = 0.03 + 0.90 * row / (rows - 1)
        top_row = []
        bottom_row = []
        for column in range(columns):
            u = -1.0 + 2.0 * column / (columns - 1)
            top_row.append(len(vertices))
            vertices.append(tuple(point_at(v, u, True) - base))
            bottom_row.append(len(vertices))
            vertices.append(tuple(point_at(v, u, False) - base))
        top_rows.append(top_row)
        bottom_rows.append(bottom_row)
    tip_top = len(vertices)
    vertices.append(tuple(point_at(1.0, 0.0, True) - base))
    tip_bottom = len(vertices)
    vertices.append(tuple(point_at(1.0, 0.0, False) - base))
    for row in range(rows - 1):
        for column in range(columns - 1):
            a, b = top_rows[row][column], top_rows[row][column + 1]
            c, d = top_rows[row + 1][column + 1], top_rows[row + 1][column]
            faces.append((a, b, c, d))
            a, b = bottom_rows[row][column], bottom_rows[row + 1][column]
            c, d = bottom_rows[row + 1][column + 1], bottom_rows[row][column + 1]
            faces.append((a, b, c, d))
    for column in range(columns - 1):
        faces.append((top_rows[-1][column], top_rows[-1][column + 1], tip_top))
        faces.append((bottom_rows[-1][column + 1], bottom_rows[-1][column], tip_bottom))
        faces.append((top_rows[0][column + 1], top_rows[0][column], bottom_rows[0][column], bottom_rows[0][column + 1]))
    faces.append((top_rows[-1][0], tip_top, tip_bottom, bottom_rows[-1][0]))
    faces.append((top_rows[-1][-1], bottom_rows[-1][-1], tip_bottom, tip_top))
    for row in range(rows - 1):
        faces.append((top_rows[row][0], top_rows[row + 1][0], bottom_rows[row + 1][0], bottom_rows[row][0]))
        faces.append((top_rows[row][-1], bottom_rows[row][-1], bottom_rows[row + 1][-1], top_rows[row + 1][-1]))
    obj = make_mesh_object(
        name,
        vertices,
        faces,
        material,
        collection,
        parent,
        custom={"role": "layered leaf crown blade", "future_secondary_animation_ready": True},
    )
    obj.location = base
    surface = obj.modifiers.new("Leaf_Surface_Soften", "SUBSURF")
    surface.subdivision_type = "CATMULL_CLARK"
    surface.levels = 1
    surface.render_levels = 1
    bevel = obj.modifiers.new("Leaf_Edge_Soften", "BEVEL")
    bevel.width = 0.010
    bevel.segments = 2
    bevel.limit_method = "ANGLE"
    return obj, base, radial, forward, side, length, width


def make_leaf_ribs(specs, material, collection, parent):
    curve_data = bpy.data.curves.new("Leaf_Ribs__CURVE", "CURVE")
    curve_data.dimensions = "3D"
    curve_data.resolution_u = 4
    curve_data.bevel_depth = 0.012
    curve_data.bevel_resolution = 3
    curve_data.fill_mode = "FULL"
    for spec in specs:
        angle, length, width, tilt = spec
        base = Vector((0.0, 0.0, 3.58)) + Vector((cos(angle), sin(angle), 0.0)) * 0.035
        radial = Vector((cos(angle), sin(angle), 0.0))
        side = Vector((-sin(angle), cos(angle), 0.0))
        forward = radial * cos(tilt) + Vector((0.0, 0.0, sin(tilt)))

        def center_at(v, u=0.0):
            half_width = width * max(0.03, sin(pi * v) ** 0.70) * (1.0 - 0.14 * v)
            ridge = 0.060 * (1.0 - abs(u)) + 0.012 * sin(pi * v)
            return base + forward * (length * v) + Vector((0.0, 0.0, -0.08 * v * v + ridge))

        spline = curve_data.splines.new("POLY")
        points = [center_at(0.06 + 0.90 * i / 7.0) for i in range(8)]
        spline.points.add(len(points) - 1)
        for point, coordinate in zip(spline.points, points):
            point.co = (*coordinate, 1.0)
        for sign in (-1.0, 1.0):
            secondary = curve_data.splines.new("POLY")
            secondary_points = []
            for i in range(4):
                v = 0.29 + 0.34 * i / 3.0
                u = sign * (0.16 + 0.38 * i / 3.0)
                secondary_points.append(center_at(v, u) + side * (width * sin(pi * v) ** 0.70 * u))
            secondary.points.add(len(secondary_points) - 1)
            for point, coordinate in zip(secondary.points, secondary_points):
                point.co = (*coordinate, 1.0)
    obj = bpy.data.objects.new("Leaf_Ribs", curve_data)
    collection.objects.link(obj)
    obj.data.materials.append(material)
    obj.parent = parent
    obj["role"] = "subtle central vein and secondary leaf rib impression"
    return obj


def make_curve(name, points, material, collection, parent=None, bevel_depth=0.04, resolution=4, custom=None):
    curve_data = bpy.data.curves.new(name + "__CURVE", "CURVE")
    curve_data.dimensions = "3D"
    curve_data.resolution_u = resolution
    curve_data.bevel_depth = bevel_depth
    curve_data.bevel_resolution = 4
    curve_data.fill_mode = "FULL"
    spline = curve_data.splines.new("BEZIER")
    spline.bezier_points.add(len(points) - 1)
    for bezier_point, coordinate in zip(spline.bezier_points, points):
        bezier_point.co = coordinate
        bezier_point.handle_left_type = "AUTO"
        bezier_point.handle_right_type = "AUTO"
    obj = bpy.data.objects.new(name, curve_data)
    collection.objects.link(obj)
    curve_data.materials.append(material)
    if parent:
        obj.parent = parent
    if custom:
        for key, value in custom.items():
            obj[key] = value
    return obj


def make_mouth(collection, material, parent):
    width = 0.32
    segments = 20
    vertices = []
    faces = []
    for depth in (0, 1):
        for row in (0, 1):
            for index in range(segments + 1):
                t = -1.0 + 2.0 * index / segments
                x = 0.5 * width * t
                center_z = 2.175 + 0.050 * abs(t) ** 1.35
                thickness = 0.035 * (1.0 - 0.22 * abs(t))
                z = center_z + (thickness if row == 0 else -thickness)
                y = -0.974 if depth == 0 else -0.918
                vertices.append((x, y, z))
    row_size = segments + 1
    front_top = 0
    front_bottom = row_size
    back_top = row_size * 2
    back_bottom = row_size * 3
    for index in range(segments):
        nxt = index + 1
        faces.append((front_top + index, front_top + nxt, front_bottom + nxt, front_bottom + index))
        faces.append((back_bottom + index, back_bottom + nxt, back_top + nxt, back_top + index))
        faces.append((front_top + index, back_top + index, back_top + nxt, front_top + nxt))
        faces.append((front_bottom + nxt, back_bottom + nxt, back_bottom + index, front_bottom + index))
    faces.append((front_top, front_bottom, back_bottom, back_top))
    faces.append((front_top + segments, back_top + segments, back_bottom + segments, front_bottom + segments))
    mouth = make_mesh_object(
        "Mouth",
        vertices,
        faces,
        material,
        collection,
        parent,
        custom={
            "role": "shallow closed 3D mouth cavity",
            "topology": "symmetric 20-segment extruded quad strip with side walls",
            "future_shape_keys": "mouth_open, mouth_smile, mouth_frown, mouth_wide, mouth_narrow",
        },
    )
    bevel = mouth.modifiers.new("Mouth_Soft_Bevel", "BEVEL")
    bevel.width = 0.012
    bevel.segments = 2
    return mouth


def make_seed_mesh(profile, material, collection, parent):
    def profile_at(z):
        if z <= profile[0][0]:
            return profile[0][1], profile[0][2]
        if z >= profile[-1][0]:
            return profile[-1][1], profile[-1][2]
        for index in range(len(profile) - 1):
            z0, rx0, ry0 = profile[index]
            z1, rx1, ry1 = profile[index + 1]
            if z0 <= z <= z1:
                amount = (z - z0) / (z1 - z0)
                return rx0 + (rx1 - rx0) * amount, ry0 + (ry1 - ry0) * amount
        return profile[-1][1], profile[-1][2]

    def basis_for(normal):
        normal = normal.normalized()
        world_up = Vector((0.0, 0.0, 1.0))
        side = world_up.cross(normal)
        if side.length < 1.0e-4:
            side = Vector((1.0, 0.0, 0.0))
        side.normalize()
        up = normal.cross(side).normalized()
        return Matrix((side, normal, up)).transposed()

    rng = random.Random(314159)
    row_counts = [8, 10, 12, 13, 14, 15, 14, 13, 12, 10, 8]
    vertices = []
    faces = []
    seed_count = 0
    for row, count in enumerate(row_counts):
        row_z = 1.12 + (3.43 - 1.12) * row / (len(row_counts) - 1)
        phase = (row % 2) * pi / count + rng.uniform(-0.10, 0.10)
        for index in range(count):
            z = row_z + rng.uniform(-0.055, 0.055)
            angle = 2.0 * pi * index / count + phase + rng.uniform(-0.15, 0.15)
            rx, ry = profile_at(z)
            x = rx * cos(angle)
            y = ry * sin(angle)
            # Keep the approval face planes clear for future facial work.
            if y < -0.52 and 1.88 < z < 3.27 and abs(x) < 0.88:
                continue
            normal = Vector((cos(angle) / max(rx, 0.001), sin(angle) / max(ry, 0.001), 0.0)).normalized()
            center = Vector((x, y, z)) + normal * 0.012
            rotation = Matrix.Rotation(rng.uniform(-0.42, 0.42), 3, normal) @ basis_for(normal)
            scale = (
                0.062 * rng.uniform(0.90, 1.10),
                0.031 * rng.uniform(0.92, 1.08),
                0.104 * rng.uniform(0.90, 1.12),
            )
            append_uv_ellipsoid(vertices, faces, center, scale, rotation=rotation, segments=10, rings=5)
            seed_count += 1
    seeds = make_mesh_object(
        "Seeds",
        vertices,
        faces,
        material,
        collection,
        parent,
        custom={
            "role": "strawberry seed field",
            "implementation": "one combined mesh of deterministic transformed seed forms; no per-seed objects",
            "runtime_ready": True,
            "seed_count": seed_count,
            "distribution": "jittered staggered rows with a clean facial mask",
        },
    )
    bevel = seeds.modifiers.new("Seed_Edge_Soften", "BEVEL")
    bevel.width = 0.004
    bevel.segments = 1
    return seeds, seed_count


def setup_studio(collection, body_material):
    ground_mat = create_material("MAT_Studio_Ground", rgb("#59616A"), roughness=0.72, specular=0.2)
    bpy.ops.mesh.primitive_plane_add(size=200.0, location=(0.0, 0.0, 0.0))
    ground = bpy.context.object
    ground.name = "Studio_Ground"
    for old_collection in list(ground.users_collection):
        old_collection.objects.unlink(ground)
    collection.objects.link(ground)
    ground.data.materials.append(ground_mat)

    wall_mat = create_material("MAT_Studio_Wall", rgb("#CDD2D7"), roughness=0.90, specular=0.12)
    wall_shader = wall_mat.node_tree.nodes.get("Principled BSDF")
    if wall_shader is not None:
        set_input(wall_shader, "Emission Color", rgb("#7B858E"))
        set_input(wall_shader, "Emission Strength", 0.20)
    wall_vertices = []
    wall_faces = []
    wall_segments = 96
    wall_radius = 18.0
    for segment in range(wall_segments):
        angle = 2.0 * pi * segment / wall_segments
        x = wall_radius * cos(angle)
        y = wall_radius * sin(angle)
        wall_vertices.extend([(x, y, 0.0), (x, y, 16.0)])
    for segment in range(wall_segments):
        nxt = (segment + 1) % wall_segments
        lower = segment * 2
        upper = lower + 1
        lower_next = nxt * 2
        upper_next = lower_next + 1
        wall_faces.append((lower, lower_next, upper_next, upper))
    make_mesh_object("Studio_Wall", wall_vertices, wall_faces, wall_mat, collection)

    world = bpy.data.worlds.new("ARVEX_Studio_World")
    world.use_nodes = True
    world.node_tree.nodes["Background"].inputs["Color"].default_value = rgb("#AEB6BF")
    world.node_tree.nodes["Background"].inputs["Strength"].default_value = 0.18
    bpy.context.scene.world = world

    def add_area(name, location, energy, size, color):
        data = bpy.data.lights.new(name, "AREA")
        data.energy = energy
        data.shape = "DISK"
        data.size = size
        data.color = color
        obj = bpy.data.objects.new(name, data)
        collection.objects.link(obj)
        obj.location = location
        direction = Vector((0.0, 0.0, 2.15)) - obj.location
        obj.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()
        return obj

    add_area("Studio_Key", (-4.5, -5.0, 7.0), 430.0, 4.0, (1.0, 0.82, 0.68))
    add_area("Studio_Fill", (4.5, -3.0, 4.8), 250.0, 5.0, (0.65, 0.80, 1.0))
    add_area("Studio_Rim", (0.0, 4.5, 6.0), 460.0, 3.2, (0.72, 0.90, 1.0))
    add_area("Studio_Front_Soft", (0.0, -6.0, 2.6), 120.0, 4.0, (1.0, 0.92, 0.84))
    return ground


def look_at(camera, target):
    direction = Vector(target) - camera.location
    camera.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()


def create_camera(name, location, target, collection, ortho_scale=None, lens=52.0):
    data = bpy.data.cameras.new(name + "__DATA")
    obj = bpy.data.objects.new(name, data)
    collection.objects.link(obj)
    obj.location = location
    data.lens = lens
    data.clip_start = 0.05
    data.clip_end = 100.0
    if ortho_scale is not None:
        data.type = "ORTHO"
        data.ortho_scale = ortho_scale
    look_at(obj, target)
    obj["role"] = "repeatable approval render camera"
    return obj


def create_cameras(collection):
    target = (0.0, 0.0, 2.15)
    cameras = {
        "front": create_camera("CAM_FRONT", (0.0, -10.0, 2.22), target, collection, ortho_scale=5.05),
        "three-quarter-left": create_camera("CAM_THREE_QUARTER_LEFT", (-7.2, -8.4, 2.55), target, collection, ortho_scale=5.20),
        "left": create_camera("CAM_LEFT", (-10.0, 0.0, 2.25), target, collection, ortho_scale=5.05),
        "back": create_camera("CAM_BACK", (0.0, 10.0, 2.22), target, collection, ortho_scale=5.05),
        "right": create_camera("CAM_RIGHT", (10.0, 0.0, 2.25), target, collection, ortho_scale=5.05),
        "three-quarter-right": create_camera("CAM_THREE_QUARTER_RIGHT", (7.2, -8.4, 2.55), target, collection, ortho_scale=5.20),
        "top": create_camera("CAM_TOP", (0.0, 0.0, 11.0), (0.0, 0.0, 1.95), collection, ortho_scale=4.95),
        "perspective": create_camera("CAM_PERSPECTIVE_HERO", (5.7, -8.4, 3.35), (0.0, 0.0, 2.28), collection, lens=58.0),
    }
    return cameras


def evaluated_counts(root):
    depsgraph = bpy.context.evaluated_depsgraph_get()
    vertices = 0
    triangles = 0
    mesh_objects = 0
    curve_objects = 0
    for obj in bpy.data.objects:
        if obj == root or obj.parent is None:
            continue
        if obj.type not in {"MESH", "CURVE", "SURFACE", "META"}:
            continue
        current = obj
        while current.parent is not None and current.parent != root:
            current = current.parent
        if current.parent != root:
            continue
        evaluated = obj.evaluated_get(depsgraph)
        evaluated_mesh = evaluated.to_mesh()
        if evaluated_mesh is None:
            continue
        try:
            evaluated_mesh.calc_loop_triangles()
            vertices += len(evaluated_mesh.vertices)
            triangles += len(evaluated_mesh.loop_triangles)
            if obj.type == "MESH":
                mesh_objects += 1
            else:
                curve_objects += 1
        finally:
            evaluated.to_mesh_clear()
    return {"vertices": vertices, "triangles": triangles, "mesh_objects": mesh_objects, "curve_objects": curve_objects}


def validate_character(root, expected_names):
    depsgraph = bpy.context.evaluated_depsgraph_get()
    boundary_edges = []
    duplicate_vertices = []
    invalid_normals = []
    transform_issues = []
    shape_key_objects = []
    armatures = []
    for obj in bpy.data.objects:
        if obj == root:
            continue
        current = obj
        is_character = False
        while current is not None:
            if current == root:
                is_character = True
                break
            current = current.parent
        if not is_character:
            continue
        if obj.type == "ARMATURE":
            armatures.append(obj.name)
        if getattr(obj.data, "shape_keys", None) is not None:
            shape_key_objects.append(obj.name)
        if obj.type == "MESH":
            mesh = obj.data
            mesh.update(calc_edges=True)
            for polygon in mesh.polygons:
                if polygon.normal.length < 0.9:
                    invalid_normals.append(obj.name)
            rounded = {}
            for vertex in mesh.vertices:
                key = tuple(round(value, 6) for value in vertex.co)
                rounded[key] = rounded.get(key, 0) + 1
            duplicate_vertices.extend([obj.name] * sum(1 for value in rounded.values() if value > 1))
            bm = bmesh.new()
            try:
                bm.from_mesh(mesh)
                holes = [edge.index for edge in bm.edges if len(edge.link_faces) != 2]
                if holes:
                    boundary_edges.append({"object": obj.name, "edges": len(holes)})
            finally:
                bm.free()
        if max(abs(value - 1.0) for value in obj.scale) > 1.0e-4:
            transform_issues.append({"object": obj.name, "issue": "non-unit scale"})
        if obj.animation_data is not None:
            transform_issues.append({"object": obj.name, "issue": "animation data present"})
    actual_names = {obj.name for obj in bpy.data.objects if obj != root and obj.parent == root}
    missing_names = sorted(set(expected_names) - actual_names)
    counts = evaluated_counts(root)
    return {
        "non_manifold_or_open_edges": boundary_edges,
        "duplicate_vertex_positions": duplicate_vertices,
        "invalid_normals": sorted(set(invalid_normals)),
        "transform_issues": transform_issues,
        "missing_root_children": missing_names,
        "armatures": armatures,
        "shape_key_objects": shape_key_objects,
        "evaluated_counts": counts,
        "runtime_triangle_target": "30,000-80,000 triangles",
        "triangle_target_met": 30000 <= counts["triangles"] <= 80000,
        "character_height": 4.42,
        "ground_contact_z": 0.0,
    }


def configure_scene():
    scene = bpy.context.scene
    scene.render.engine = "BLENDER_EEVEE_NEXT"
    scene.render.resolution_x = 768
    scene.render.resolution_y = 768
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGB"
    scene.render.film_transparent = False
    scene.render.filepath = os.path.join(PREVIEW_DIR, "front.png")
    scene.render.use_file_extension = True
    scene.render.image_settings.color_depth = "8"
    scene.render.engine = "BLENDER_EEVEE_NEXT"
    scene.render.fps = 24
    scene.view_settings.view_transform = "AgX"
    try:
        scene.view_settings.look = "AgX - Medium High Contrast"
    except Exception:
        pass
    scene.view_settings.exposure = -0.05
    scene.view_settings.gamma = 1.0


def write_asset_notes(root, validation, blender_version, seed_count):
    payload = {
        "asset": "ARVEX v0.3A Phase 1 Base Model",
        "scope": "Neutral production base only; no rig, animation, shape keys, visemes, GLB export, Electron, or React integration.",
        "blender_version": blender_version,
        "character_height_units": 4.42,
        "axis": "Faces Blender -Y; feet touch Z=0; centered on world origin.",
        "references": [
            "reference/arvex-original.png identity authority",
            "reference/arvex-identity-turnaround.png appearance and premium CGI intent",
            "reference/arvex-neutral-modeling-sheet.png geometry and view authority",
        ],
        "seed_implementation": "One combined Seeds mesh with deterministic staggered rows, jittered scale/phase, shared material, and a facial clearance mask; no hundreds of seed objects.",
        "materials": [
            "MAT_Body_Strawberry",
            "MAT_Leaf_Crown",
            "MAT_Leaf_Ribs",
            "MAT_Seeds_Warm_Beige",
            "MAT_Eye_Sclera_Cream",
            "MAT_Iris_Olive",
            "MAT_Pupil_Gloss",
            "MAT_Catchlight",
            "MAT_Brow_Trim",
            "MAT_Mouth_Inner",
            "MAT_Studio_Ground",
        ],
        "modifiers": [
            "Body_Subdivision: Catmull-Clark level 2",
            "Leaf_Edge_Soften: bevel 0.010, 2 segments per leaf",
            "Seed_Edge_Soften: bevel 0.004, 1 segment",
            "Mouth_Soft_Bevel: bevel 0.012, 2 segments",
        ],
        "topology_strategy": "Primary body uses symmetric concentric quad rings with poles confined to the crown/bottom caps. Deforming limbs use capped quad tubes. Eyes, irises, pupils, brows, and mouth are separate controllable geometry. Mouth is a closed shallow extruded quad strip designed for later symmetric facial shapes.",
        "sculpt_retopology": "No sculpt or retopology pass was used; the base was authored procedurally as clean symmetric meshes with restrained preview density.",
        "seed_count": seed_count,
        "validation": validation,
    }
    root["validation_json"] = json.dumps(validation, sort_keys=True)
    root["asset_notes_json"] = json.dumps(payload, sort_keys=True)
    text = bpy.data.texts.get("ARVEX_v03A_MODEL_NOTES") or bpy.data.texts.new("ARVEX_v03A_MODEL_NOTES")
    text.clear()
    text.write(json.dumps(payload, indent=2, sort_keys=True))


def render_previews(cameras):
    scene = bpy.context.scene
    order = [
        "front",
        "three-quarter-left",
        "left",
        "back",
        "right",
        "three-quarter-right",
        "top",
        "perspective",
    ]
    for key in order:
        scene.camera = cameras[key]
        scene.render.filepath = os.path.join(PREVIEW_DIR, key + ".png")
        bpy.ops.render.render(write_still=True)


def build():
    os.makedirs(PREVIEW_DIR, exist_ok=True)
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    configure_scene()

    character_collection = ensure_collection("ARVEX_CHARACTER")
    face_collection = ensure_collection("ARVEX_FACE", character_collection)
    limbs_collection = ensure_collection("ARVEX_LIMBS", character_collection)
    crown_collection = ensure_collection("ARVEX_LEAF_CROWN", character_collection)
    seed_collection = ensure_collection("ARVEX_SEEDS", character_collection)
    studio_collection = ensure_collection("ARVEX_STUDIO")

    root = make_empty("ARVEX_ROOT", character_collection, location=(0.0, 0.0, 0.0))
    root["asset_version"] = "ARVEX v0.3A Phase 1"
    root["canonical_asset"] = True
    root["face_forward_axis"] = "-Y"
    root["character_height_units"] = 4.42
    root["approval_checkpoint"] = True
    root["rig_present"] = False
    root["animation_present"] = False
    root["shape_keys_present"] = False
    root["integration_present"] = False

    face = make_empty("FACE_CONTROLS", face_collection, root)
    limbs = make_empty("LIMBS_NEUTRAL", limbs_collection, root)
    crown = make_empty("Leaf_Crown", crown_collection, root)
    seeds_group = make_empty("SEEDS_FIELD", seed_collection, root)

    body_material = create_body_material()
    leaf_material = create_leaf_material()
    leaf_rib_material = create_material("MAT_Leaf_Ribs", rgb("#8EAE4A"), roughness=0.48, specular=0.22)
    seed_material = create_seed_material()
    eye_material = create_eye_material()
    iris_material = create_iris_material()
    pupil_material = create_material("MAT_Pupil_Gloss", rgb("#050806"), roughness=0.11, specular=0.70)
    catchlight_material = create_material("MAT_Catchlight", rgb("#FFFFFF"), roughness=0.04, specular=0.82)
    brow_material = create_material("MAT_Brow_Trim", rgb("#2B1512"), roughness=0.36, specular=0.30)
    mouth_material = create_material("MAT_Mouth_Inner", rgb("#2A0B0B"), roughness=0.30, specular=0.24)

    body, profile = make_body(character_collection, body_material, root)

    eye_centers = {"L": Vector((-0.48, -0.80, 2.66)), "R": Vector((0.48, -0.80, 2.66))}
    for side, center in eye_centers.items():
        eye = make_ellipsoid_object(
            "Eye_" + side,
            center,
            (0.39, 0.235, 0.445),
            eye_material,
            face_collection,
            face,
            segments=32,
            rings=16,
            custom={"role": "controllable stylized sclera", "future_controls": "gaze, blink_" + side.lower()},
        )
        iris_center = (center.x, -1.016, center.z + 0.002)
        make_ellipsoid_object(
            "Iris_" + side,
            iris_center,
            (0.205, 0.062, 0.235),
            iris_material,
            face_collection,
            face,
            segments=28,
            rings=12,
            custom={"role": "separate controllable iris", "future_controls": "gaze_" + side.lower()},
        )
        make_ellipsoid_object(
            "Pupil_" + side,
            (center.x, -1.079, center.z + 0.004),
            (0.102, 0.028, 0.132),
            pupil_material,
            face_collection,
            face,
            segments=24,
            rings=10,
            custom={"role": "separate dark pupil", "future_controls": "gaze_" + side.lower()},
        )
        make_ellipsoid_object(
            "Catchlight_" + side,
            (center.x - 0.075, -1.116, center.z + 0.105),
            (0.050, 0.018, 0.064),
            catchlight_material,
            face_collection,
            face,
            segments=16,
            rings=8,
            custom={"role": "controlled primary eye catchlight"},
        )
        make_ellipsoid_object(
            "Catchlight_Small_" + side,
            (center.x + 0.072, -1.110, center.z - 0.10),
            (0.020, 0.010, 0.025),
            catchlight_material,
            face_collection,
            face,
            segments=12,
            rings=6,
            custom={"role": "controlled secondary eye catchlight"},
        )
        rx, rz = 0.34, 0.38
        lid_points = []
        for index in range(11):
            t = pi * (0.08 + 0.84 * index / 10.0)
            x = center.x + rx * cos(t)
            z = center.z + rz * sin(t)
            surface = max(0.0, 1.0 - ((x - center.x) / rx) ** 2 - ((z - center.z) / rz) ** 2)
            y = center.y - 0.235 * math.sqrt(surface) - 0.035
            lid_points.append((x, y, z))
        make_curve(
            "Eyelid_Trim_" + side,
            lid_points,
            brow_material,
            face_collection,
            face,
            bevel_depth=0.018,
            custom={"role": "subtle upper eye integration trim"},
        )

    make_curve(
        "Brow_L",
        [(-0.86, -0.90, 3.28), (-0.69, -0.93, 3.36), (-0.48, -0.95, 3.38), (-0.28, -0.94, 3.32), (-0.17, -0.92, 3.30)],
        brow_material,
        face_collection,
        face,
        bevel_depth=0.055,
        custom={"role": "controllable neutral eyebrow", "future_controls": "brow_up_L, brow_down_L"},
    )
    make_curve(
        "Brow_R",
        [(0.17, -0.92, 3.30), (0.28, -0.94, 3.32), (0.48, -0.95, 3.38), (0.69, -0.93, 3.36), (0.86, -0.90, 3.28)],
        brow_material,
        face_collection,
        face,
        bevel_depth=0.055,
        custom={"role": "controllable neutral eyebrow", "future_controls": "brow_up_R, brow_down_R"},
    )
    make_mouth(face_collection, mouth_material, face)

    arm_specs = {
        "L": ([(-0.94, -0.005, 2.20), (-1.12, -0.03, 1.98), (-1.20, -0.06, 1.73), (-1.18, -0.09, 1.49), (-1.12, -0.11, 1.34)], [-0.0, 0.16, 0.15, 0.14, 0.13]),
        "R": ([(0.94, -0.005, 2.20), (1.12, -0.03, 1.98), (1.20, -0.06, 1.73), (1.18, -0.09, 1.49), (1.12, -0.11, 1.34)], [0.0, 0.16, 0.15, 0.14, 0.13]),
    }
    for side, (points, radii) in arm_specs.items():
        radii = [0.16 if value == 0.0 else value for value in radii]
        make_tube(
            "Arm_" + side,
            points,
            radii,
            16,
            body_material,
            limbs_collection,
            limbs,
            custom={"role": "short separated stylized arm", "future_deformation_ready": True},
        )
        make_hand("Hand_" + side, points[-1], -1 if side == "L" else 1, body_material, limbs_collection, limbs)

    for side, x in (("L", -0.43), ("R", 0.43)):
        make_tube(
            "Leg_" + side,
            [(x, -0.005, 1.02), (x * 1.04, -0.015, 0.76), (x * 1.08, -0.06, 0.40)],
            [0.165, 0.16, 0.145],
            16,
            body_material,
            limbs_collection,
            limbs,
            custom={"role": "short symmetrical leg", "future_deformation_ready": True},
        )
        foot = make_ellipsoid_object(
            "Foot_" + side,
            (x * 1.10, -0.18, 0.18),
            (0.36, 0.46, 0.18),
            body_material,
            limbs_collection,
            limbs,
            segments=24,
            rings=12,
            custom={"role": "rounded grounded foot", "ground_contact_z": 0.0},
        )

    leaf_configs = [
        (-pi / 2 + 0.00, 0.78, 0.39, 0.46),
        (-pi / 2 + 0.72, 0.88, 0.36, 0.34),
        (-pi / 2 + 1.42, 0.76, 0.37, 0.39),
        (-pi / 2 + 2.15, 0.88, 0.35, 0.30),
        (-pi / 2 + 2.86, 0.79, 0.37, 0.37),
        (-pi / 2 + 3.55, 0.88, 0.36, 0.33),
        (-pi / 2 + 4.23, 0.79, 0.38, 0.42),
        (-pi / 2 + 4.93, 0.90, 0.35, 0.31),
        (-pi / 2 + 0.33, 0.72, 0.34, 1.05),
        (-pi / 2 + 1.87, 0.72, 0.33, 0.94),
        (-pi / 2 + 3.22, 0.70, 0.34, 1.02),
        (-pi / 2 + 4.55, 0.70, 0.33, 0.96),
    ]
    leaf_specs_for_ribs = []
    for index, (angle, length, width, tilt) in enumerate(leaf_configs, start=1):
        leaf_name = "CrownLeaf_{:02d}".format(index)
        make_leaf(leaf_name, angle, length, width, tilt, leaf_material, crown_collection, crown)
        leaf_specs_for_ribs.append((angle, length, width, tilt))
    make_ellipsoid_object(
        "Leaf_Crown_Base",
        (0.0, 0.0, 3.59),
        (0.30, 0.26, 0.16),
        leaf_material,
        crown_collection,
        crown,
        segments=24,
        rings=12,
        custom={"role": "layered crown attachment hub"},
    )
    make_leaf_ribs(leaf_specs_for_ribs, leaf_rib_material, crown_collection, crown)
    make_seed_mesh(profile, seed_material, seed_collection, seeds_group)

    setup_studio(studio_collection, body_material)
    cameras = create_cameras(studio_collection)

    expected_root_children = ["FACE_CONTROLS", "LIMBS_NEUTRAL", "Leaf_Crown", "SEEDS_FIELD", "Body"]
    validation = validate_character(root, expected_root_children)
    write_asset_notes(root, validation, bpy.app.version_string, bpy.data.objects.get("Seeds").get("seed_count", 0))

    scene["ARVEX_asset_version"] = "v0.3A"
    scene["ARVEX_validation"] = json.dumps(validation, sort_keys=True)
    scene["ARVEX_scope_stop_point"] = "Human visual approval before rigging"
    scene.camera = cameras["perspective"]
    bpy.ops.wm.save_as_mainfile(filepath=BLEND_PATH)
    render_previews(cameras)
    scene.camera = cameras["perspective"]
    bpy.ops.wm.save_as_mainfile(filepath=BLEND_PATH)
    print("ARVEX_BUILD_VALIDATION " + json.dumps(validation, sort_keys=True))
    print("ARVEX_BLEND " + BLEND_PATH)
    print("ARVEX_PREVIEWS " + PREVIEW_DIR)


if __name__ == "__main__":
    build()
