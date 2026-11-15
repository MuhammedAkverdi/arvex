# ARVEX glTF independent validation

File: assets/3d/runtime/arvex.glb

SHA256: 58b773268d064e118ea12b7d9727353e1561cbb6d75dab8b2433d7dd8019de74

Khronos glTF Validator 2.0.0-dev.3.10: **0 errors, 0 warnings**. Full unfiltered issues in khronos-validation.json.

Independent structural assertions: internal buffer/images, accessor bounds, skin indices, valid material/texture references, identical target vertex counts, all required morph names, seven separately named clips, DEF-only skin joints, no authoring controls.

- GLB bytes: 11026996
- Triangles: 81610
- Exported vertices including UV/material/normal splits: 52060
- Fixed-topology Blender export vertices: 41233
- Meshes: 47; material primitives/draws: 51
- Bones: 23
- Materials: 12; texture references: 11; images: 11
- Texture GPU estimate (RGBA8 + mipmaps): 69.67 MiB; excludes morph textures, environment and buffers.

## Clips

- ARVEX_Acknowledge: 0.800 s; 69 channels; translation, rotation, scale
- ARVEX_Idle: 8.000 s; 69 channels; translation, rotation, scale
- ARVEX_Listening: 4.000 s; 69 channels; translation, rotation, scale
- ARVEX_SpeakingBase: 3.000 s; 69 channels; translation, rotation, scale
- ARVEX_Thinking: 5.000 s; 69 channels; translation, rotation, scale
- ARVEX_BlinkDouble: 0.600 s; 20 channels; weights
- ARVEX_BlinkSingle: 0.200 s; 20 channels; weights

## Textures

- arvex_body_normal: 2048 × 2048
- arvex_body_basecolor: 2048 × 2048
- arvex_body_roughness: 1024 × 1024
- arvex_leaf_normal: 1024 × 1024
- arvex_leaf_basecolor: 1024 × 1024
- arvex_leaf_roughness: 512 × 512
- arvex_eye_normal: 512 × 512
- arvex_eye_basecolor: 1024 × 1024
- arvex_eye_roughness: 512 × 512
- arvex_seed_basecolor: 512 × 512
- arvex_seed_roughness: 256 × 256

## Export-only adjustments

Frozen neutral angle-selected bevel edges to weights; clamp_overlap false in export copy only. Basis and all targets 400 vertices / 402 polygons; combined targets never reevaluate bevel.

All shape targets evaluate on fixed indices; runtime combinations are linear morph sums, never dynamic bevel reevaluation. No canonical source changes. Control/IK/track/volume-driver results baked at 30 FPS onto deformation bones. Approved blink keyframe handles copied to export shape-key Actions.

Subdivision after armature on Body/arms/legs is evaluated before exported linear skinning; interpolated weights retained. Restrained state poses require runtime visual parity review.

## Issues

- [2] UNUSED_OBJECT: This object may be unused. (/meshes/3/primitives/0/attributes/TEXCOORD_0)
- [2] UNUSED_OBJECT: This object may be unused. (/meshes/4/primitives/0/attributes/TEXCOORD_0)
- [2] UNUSED_OBJECT: This object may be unused. (/meshes/5/primitives/0/attributes/TEXCOORD_0)
- [2] UNUSED_OBJECT: This object may be unused. (/meshes/6/primitives/0/attributes/TEXCOORD_0)
- [2] UNUSED_OBJECT: This object may be unused. (/meshes/7/primitives/0/attributes/TEXCOORD_0)
- [2] UNUSED_OBJECT: This object may be unused. (/meshes/8/primitives/0/attributes/TEXCOORD_0)
- [2] UNUSED_OBJECT: This object may be unused. (/meshes/26/primitives/1/attributes/TEXCOORD_0)
- [2] UNUSED_OBJECT: This object may be unused. (/meshes/27/primitives/1/attributes/TEXCOORD_0)
- [2] UNUSED_OBJECT: This object may be unused. (/meshes/29/primitives/0/attributes/TEXCOORD_0)
- [2] UNUSED_OBJECT: This object may be unused. (/meshes/30/primitives/0/attributes/TEXCOORD_0)
- [2] UNUSED_OBJECT: This object may be unused. (/meshes/31/primitives/1/attributes/TEXCOORD_0)
- [2] UNUSED_OBJECT: This object may be unused. (/meshes/32/primitives/1/attributes/TEXCOORD_0)
- [2] UNUSED_OBJECT: This object may be unused. (/meshes/43/primitives/0/attributes/TEXCOORD_0)
- [2] UNUSED_OBJECT: This object may be unused. (/meshes/44/primitives/0/attributes/TEXCOORD_0)
- [2] UNUSED_OBJECT: This object may be unused. (/meshes/45/primitives/0/attributes/TEXCOORD_0)
- [2] UNUSED_OBJECT: This object may be unused. (/accessors/73)
- [2] UNUSED_OBJECT: This object may be unused. (/accessors/128)
- [2] UNUSED_OBJECT: This object may be unused. (/accessors/183)
- [2] UNUSED_OBJECT: This object may be unused. (/accessors/198)
- [2] UNUSED_OBJECT: This object may be unused. (/accessors/213)
- [2] UNUSED_OBJECT: This object may be unused. (/accessors/228)
- [2] UNUSED_OBJECT: This object may be unused. (/accessors/398)
- [2] UNUSED_OBJECT: This object may be unused. (/accessors/427)
- [2] UNUSED_OBJECT: This object may be unused. (/accessors/453)
- [2] UNUSED_OBJECT: This object may be unused. (/accessors/468)
- [2] UNUSED_OBJECT: This object may be unused. (/accessors/498)
- [2] UNUSED_OBJECT: This object may be unused. (/accessors/527)
- [2] UNUSED_OBJECT: This object may be unused. (/accessors/625)
- [2] UNUSED_OBJECT: This object may be unused. (/accessors/680)
- [2] UNUSED_OBJECT: This object may be unused. (/accessors/695)

## Reference tooling

[Khronos glTF Validator](https://github.com/KhronosGroup/glTF-Validator); [Three.js GLTFLoader](https://threejs.org/docs/pages/GLTFLoader.html). Visual runtime parity and live microphone/Gemini acceptance are separate from structural validation.
