# ARVEX v0.3A — Phase 1 Base Model Report

Status: base model and approval renders complete. This is the human visual approval checkpoint; no rig, animation, shape keys, visemes, GLB export, Electron integration, React Three Fiber work, or v0.4 reasoning work was added.

1. Blender: 4.5.14 LTS (build 2026-09-15, Windows x64).
2. Executable used: `C:\Users\<kullanici>\Desktop\arvexai\.tools\blender-4.5.14\blender-4.5.14-windows-x64\blender.exe`.
3. Master file: `assets/3d/arvex_master.blend`.
4. Approximate character height: 4.42 Blender units; feet touch Z=0; face points Blender -Y.
5. Hierarchy:
   - `ARVEX_ROOT`
     - `Body`
     - `FACE_CONTROLS`: `Eye_L/R`, `Iris_L/R`, `Pupil_L/R`, `Catchlight_L/R`, `Catchlight_Small_L/R`, `Eyelid_Trim_L/R`, `Brow_L/R`, `Mouth`
     - `LIMBS_NEUTRAL`: `Arm_L/R`, `Hand_L/R`, `Leg_L/R`, `Foot_L/R`
     - `Leaf_Crown`: `Leaf_Crown_Base`, `CrownLeaf_01`–`CrownLeaf_12`, `Leaf_Ribs`
     - `SEEDS_FIELD`: `Seeds`
   - Studio-only objects: `Studio_Ground`, `Studio_Wall`, `Studio_Key`, `Studio_Fill`, `Studio_Rim`, `Studio_Front_Soft`, and the eight `CAM_*` cameras.
6. Evaluated character geometry: 79,898 triangles and 40,649 vertices across 34 mesh objects and 5 curve objects; within the 30,000–80,000 triangle target.
7. Seeds: 107 pale beige seed forms in one combined `Seeds` mesh with deterministic staggered rows, per-seed scale/angle/height jitter, shared material, and a facial clearance mask; no per-seed object proliferation.
8. Preview materials: `MAT_Body_Strawberry`, `MAT_Leaf_Crown`, `MAT_Leaf_Ribs`, `MAT_Seeds_Warm_Beige`, `MAT_Eye_Sclera_Cream`, `MAT_Iris_Olive`, `MAT_Pupil_Gloss`, `MAT_Catchlight`, `MAT_Brow_Trim`, `MAT_Mouth_Inner`, `MAT_Studio_Ground`, and `MAT_Studio_Wall`.
9. Modifiers: body Catmull–Clark subdivision level 2; each crown leaf Catmull–Clark level 1 plus a small edge bevel; seeds bevel; mouth soft bevel. No armature or deformation modifier.
10. Topology strategy: symmetric concentric quad rings on the primary body, capped quad tubes for deforming limbs, separate controllable eye/iris/pupil/brow geometry, and a closed symmetric extruded quad-strip mouth cavity with side walls for later mouth shapes.
11. Sculpt/retopology: none; the base was authored procedurally as restrained symmetric production meshes. No high-density sculpt was left in the file.
12. Preview renders:
   - `assets/3d/previews/front.png`
   - `assets/3d/previews/three-quarter-left.png`
   - `assets/3d/previews/left.png`
   - `assets/3d/previews/back.png`
   - `assets/3d/previews/right.png`
   - `assets/3d/previews/three-quarter-right.png`
   - `assets/3d/previews/top.png`
   - `assets/3d/previews/perspective.png`
13. Geometry validation: zero non-manifold/open edges; zero duplicate vertex positions; zero invalid normals; zero non-unit-scale or animation-data issues; no missing root children; no armatures; no shape keys; triangle target met.
14. Known compromises: preview materials are temporary PBR materials rather than final textures; eyebrows/upper-eye trims are separate curve geometry; the crown uses separate leaf meshes with a shared rib curve; the face is neutral and intentionally has no final blendshapes, eyelid system, or visemes yet.
15. Before rigging: human approval should confirm the front/side/back/top silhouettes, eye depth and spacing, neutral mouth scale, arm separation, crown layering, seed density, and the 4.42-unit height. Any identity or proportion changes should happen at this checkpoint before adding rig controls.

The editable source also contains the structured `ARVEX_v03A_MODEL_NOTES` text block and JSON validation metadata inside the `.blend` file.
