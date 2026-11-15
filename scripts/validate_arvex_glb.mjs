import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import validator from 'gltf-validator';

const directory = new URL('../assets/3d/runtime/', import.meta.url);
const bytes = readFileSync(new URL('arvex.glb', directory));
assert.equal(bytes.readUInt32LE(0), 0x46546c67);
assert.equal(bytes.readUInt32LE(4), 2);
assert.equal(bytes.readUInt32LE(8), bytes.length);
const jsonLength = bytes.readUInt32LE(12);
const gltf = JSON.parse(bytes.subarray(20, 20 + jsonLength).toString());
const binStart = 20 + jsonLength + 8;
const bin = bytes.subarray(binStart);
const validation = await validator.validateBytes(new Uint8Array(bytes), {
  uri: 'arvex.glb', maxIssues: 0,
  externalResourceFunction: (uri) => { throw new Error(`Unexpected external resource ${uri}`); },
});
writeFileSync(new URL('khronos-validation.json', directory), JSON.stringify(validation, null, 2));

const components = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const widths = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };
for (const a of gltf.accessors) {
  assert(a.count > 0); assert(components[a.componentType]); assert(widths[a.type]);
  if (a.bufferView !== undefined) {
    const v = gltf.bufferViews[a.bufferView]; assert(v);
    const stride = v.byteStride ?? components[a.componentType] * widths[a.type];
    assert((a.byteOffset ?? 0) + stride * (a.count - 1) + components[a.componentType] * widths[a.type] <= v.byteLength);
  }
}
const required = ['blink_L','blink_R','blink_both','mouth_open','mouth_smile','mouth_frown','mouth_wide','mouth_narrow',
  'brow_up_L','brow_up_R','brow_down_L','brow_down_R','cheek_up',
  ...['sil','A','E','I','O','U','MBP','FV','L','SZ','CH'].map((v) => `viseme_${v}`),'blink_cover','blink_recede'];
const names = new Set(); let vertices = 0; let triangles = 0; let primitives = 0;
const structure = [];
for (const mesh of gltf.meshes) {
  const targetNames = mesh.extras?.targetNames ?? [];
  targetNames.forEach((n) => names.add(n));
  for (const p of mesh.primitives) {
    primitives++;
    const count = gltf.accessors[p.attributes.POSITION].count;
    vertices += count;
    assert.equal(p.mode ?? 4, 4);
    triangles += gltf.accessors[p.indices].count / 3;
    assert(gltf.materials[p.material]);
    for (const target of p.targets ?? []) {
      for (const accessor of Object.values(target)) assert.equal(gltf.accessors[accessor].count, count);
    }
    if (p.targets) assert.equal(p.targets.length, targetNames.length);
    assert(p.attributes.JOINTS_0 !== undefined && p.attributes.WEIGHTS_0 !== undefined);
  }
  structure.push({ name: mesh.name, primitives: mesh.primitives.length, targets: targetNames });
}
required.forEach((n) => assert(names.has(n), `Missing morph: ${n}`));
assert(gltf.skins.length > 0);
const bones = [...new Set(gltf.skins.flatMap((s) => s.joints.map((i) => gltf.nodes[i].name)))];
assert(bones.every((n) => n.startsWith('DEF_')));
assert(!gltf.nodes.some((n) => /^(CTRL_|MCH_|SHAPE_)/.test(n.name)));
const animations = gltf.animations.map((a) => {
  const ends = a.samplers.map((s) => gltf.accessors[s.input].max?.[0] ?? 0);
  return { name: a.name, duration: Math.max(...ends), channels: a.channels.length,
    paths: [...new Set(a.channels.map((c) => c.target.path))] };
});
for (const n of ['Idle','Listening','Thinking','SpeakingBase','BlinkSingle','BlinkDouble','Acknowledge']) {
  assert(animations.some((a) => a.name === `ARVEX_${n}`), `Missing clip ${n}`);
}
assert.equal(animations.length, 7);
for (const a of gltf.animations) {
  for (const c of a.channels) { assert(gltf.nodes[c.target.node]); assert(a.samplers[c.sampler]); }
  if (a.name.startsWith('ARVEX_Blink')) assert(a.channels.every((c) => c.target.path === 'weights'));
  else assert(a.channels.every((c) => c.target.path !== 'weights'));
}
let textureBytes = 0;
const images = gltf.images.map((im) => {
  assert.equal(im.uri, undefined); const view = gltf.bufferViews[im.bufferView]; assert(view);
  const image = bin.subarray(view.byteOffset ?? 0, (view.byteOffset ?? 0) + view.byteLength);
  assert.equal(image.readUInt32BE(0), 0x89504e47);
  const width = image.readUInt32BE(16), height = image.readUInt32BE(20);
  textureBytes += width * height * 4 * 4 / 3;
  return { name: im.name, width, height, pngBytes: view.byteLength };
});
for (const t of gltf.textures) assert(gltf.images[t.source]);
for (const material of gltf.materials) {
  for (const info of [material.pbrMetallicRoughness?.baseColorTexture, material.pbrMetallicRoughness?.metallicRoughnessTexture,
    material.normalTexture, material.occlusionTexture, material.emissiveTexture]) {
    if (info) assert(gltf.textures[info.index]);
  }
}
const manifest = JSON.parse(readFileSync(new URL('export-manifest.json', directory)));
const summary = { sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length,
  triangles, vertices, primitives, bones, animations, morphNames: [...names],
  materialCount: gltf.materials.length, textureCount: gltf.textures.length, images,
  rgba8MipTextureMiB: textureBytes / 2 ** 20, structure,
  issues: { errors: validation.issues.numErrors, warnings: validation.issues.numWarnings,
    infos: validation.issues.numInfos }, extensions: gltf.extensionsUsed };
writeFileSync(new URL('runtime-inspection.json', directory), JSON.stringify(summary, null, 2));
const markdown = `# ARVEX glTF independent validation\n\nFile: assets/3d/runtime/arvex.glb\n\nSHA256: ${summary.sha256}\n\nKhronos glTF Validator ${validator.version()}: **${summary.issues.errors} errors, ${summary.issues.warnings} warnings**. Full unfiltered issues in khronos-validation.json.\n\nIndependent structural assertions: internal buffer/images, accessor bounds, skin indices, valid material/texture references, identical target vertex counts, all required morph names, seven separately named clips, DEF-only skin joints, no authoring controls.\n\n- GLB bytes: ${bytes.length}\n- Triangles: ${triangles}\n- Exported vertices including UV/material/normal splits: ${vertices}\n- Fixed-topology Blender export vertices: ${manifest.export_mesh_counts.vertices}\n- Meshes: ${gltf.meshes.length}; material primitives/draws: ${primitives}\n- Bones: ${bones.length}\n- Materials: ${gltf.materials.length}; texture references: ${gltf.textures.length}; images: ${images.length}\n- Texture GPU estimate (RGBA8 + mipmaps): ${(textureBytes / 2 ** 20).toFixed(2)} MiB; excludes morph textures, environment and buffers.\n\n## Clips\n\n${animations.map((a) => `- ${a.name}: ${a.duration.toFixed(3)} s; ${a.channels} channels; ${a.paths.join(', ')}`).join('\n')}\n\n## Textures\n\n${images.map((i) => `- ${i.name}: ${i.width} × ${i.height}`).join('\n')}\n\n## Export-only adjustments\n\n${manifest.mouth_fix}\n\nAll shape targets evaluate on fixed indices; runtime combinations are linear morph sums, never dynamic bevel reevaluation. No canonical source changes. Control/IK/track/volume-driver results baked at 30 FPS onto deformation bones. Approved blink keyframe handles copied to export shape-key Actions.\n\n${manifest.modifier_order_note}\n\n## Issues\n\n${validation.issues.messages.map((i) => `- [${i.severity}] ${i.code}: ${i.message} (${i.pointer ?? ''})`).join('\n') || 'None.'}\n\n## Reference tooling\n\n[Khronos glTF Validator](https://github.com/KhronosGroup/glTF-Validator); [Three.js GLTFLoader](https://threejs.org/docs/pages/GLTFLoader.html). Visual runtime parity and live microphone/Gemini acceptance are separate from structural validation.\n`;
writeFileSync(new URL('ARVEX_GLTF_VALIDATION.md', directory), markdown);
console.log(JSON.stringify({ ...summary, structure: undefined, images: undefined }, null, 2));
assert.equal(validation.issues.numErrors, 0, 'Khronos validator errors; inspect report');
