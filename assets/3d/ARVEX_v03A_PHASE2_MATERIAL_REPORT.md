# ARVEX v0.3A Phase 2 — UV, materials and textures

Canonical asset: [arvex_master.blend](C:/Users/<kullanici>/Desktop/arvexai/assets/3d/arvex_master.blend).

Human material approval checkpoint. Authored with Blender 4.5.14 LTS. No approved mesh positions, faces, transforms, proportions, placement, crown arrangement or seed distribution were changed. No rig, animation, shape keys, visemes, runtime export or application integration was created.

1. **UV strategy.** The body and all eight red limb objects share one uniquely packed skin atlas. Body seams follow the rear meridian and hidden crown/bottom cap boundaries; limb seams follow the rear and end caps; hands and feet use hidden rear pole seams. The 12 leaf blades and crown hub share a separate uniquely packed atlas, with cuts along each blade's top perimeter. UVs are named `UV_Production`. Paired eyes intentionally share atlas tiles, including their occluded rear projections. All 107 seeds intentionally share a canonical spherical UV tile. Mouth, brows, pupils and catchlights have small ready-to-use UV layouts but no unique image allocation. The constant-material vein mesh does not require UVs.

2. **Texture resolutions.** All maps are PNG, at or below 2048 pixels. No 4K maps or per-leaf/per-seed texture sets were made.

   | Shared set | Base Color | Roughness | Tangent Normal |
   |---|---:|---:|---:|
   | Body + arms/hands/legs/feet | 2048² | 1024² | 2048² |
   | 12 leaves + crown hub | 1024² | 512² | 1024² |
   | Sclera + olive iris | 1024² | 512² | 512² |
   | 107 seeds | 512² | 256² | None |

3. **Texture files created.** External files are in [textures](C:/Users/<kullanici>/Desktop/arvexai/assets/3d/textures), linked relative to the master as `//textures/…`, and also packed into the `.blend`.

   - `arvex_body_basecolor.png`, `arvex_body_roughness.png`, `arvex_body_normal.png`
   - `arvex_leaf_basecolor.png`, `arvex_leaf_roughness.png`, `arvex_leaf_normal.png`
   - `arvex_eye_basecolor.png`, `arvex_eye_roughness.png`, `arvex_eye_normal.png`
   - `arvex_seed_basecolor.png`, `arvex_seed_roughness.png`

4. **Body material.** Deep strawberry red with low-frequency spatial color variation, organic roughness and fine skin grain. Seed neighborhoods receive restrained contact-color and roughness variation. Normal strength is 0.45 to keep grain subtle. Limbs use the same atlas/material, with only slight value and roughness differences. Metallic, subsurface and clearcoat are zero; softness comes from the albedo/roughness/normal response rather than waxy transmission.

5. **Seeds.** Warm pale beige/yellow, with subdued edge/pole color variation and matte roughness. The skin contact response supports their embedded appearance. Geometry remains exactly as approved; no additional seed objects or polygons were made.

6. **Leaves.** Natural green, small differences between blades, subdued lighter vein coloration, fine tangent-normal vein detail, and semi-matte roughness variation. Existing geometric veins use a related subdued constant green material. No transparency or leaf transmission is used.

7. **Eyes.** Warm off-white sclera with small roughness variation; olive irises with radial fibers, outer-ring tonal depth and subtle normal detail. Pupils use a deep dark dielectric material at roughness 0.10. Existing catchlight geometry is retained and uses a warm white glossy material. No additional cornea or changed eye geometry was introduced.

8. **Mouth/brows.** Warm dark reddish inner-mouth material at roughness 0.69; warm brown brows and eyelid trim at roughness 0.64. Neither uses an extra texture set, metallic response or lipstick-like gloss.

9. **glTF compatibility.** Character graphs contain only Image Texture, Normal Map, Principled BSDF and Material Output nodes. Base Color is sRGB; Roughness and Normal are Non-Color. Metallic is zero, with no SSS, transmission, coat or character emission dependency. Texture images feed ordinary metallic-roughness PBR inputs. The bundled Blender glTF exporter was checked: constant Normal Map Strength is supported as `normalTexture.scale`. Closed meshes use backface culling; the approved leaf undersides are actual geometry. A later export can pack roughness into glTF metallic-roughness channels. No final GLB was exported at this checkpoint.

10. **Texture memory.** Eleven unique maps occupy approximately 4.04 MiB on disk. Conservative RGBA8 GPU estimates: 52.25 MiB without mipmaps, 69.67 MiB with a full mip chain. Single-channel storage or later GPU compression can reduce this; neither reduction is assumed in the estimate. Packed copies increase `.blend` disk size, not the number of distinct runtime maps.

11. **Triangle count.** Before: 76,578. After: 76,578. Evaluated vertices remain 38,653 across 39 character mesh objects. Every approved mesh's vertex/face/transform hash was compared before and after. Geometry edits: none.

12. **Preview paths.** Standard cameras and studio framing were preserved; three 1024² material close-up cameras were added.

   - [front.png](C:/Users/<kullanici>/Desktop/arvexai/assets/3d/previews/front.png)
   - [three-quarter-left.png](C:/Users/<kullanici>/Desktop/arvexai/assets/3d/previews/three-quarter-left.png)
   - [left.png](C:/Users/<kullanici>/Desktop/arvexai/assets/3d/previews/left.png)
   - [back.png](C:/Users/<kullanici>/Desktop/arvexai/assets/3d/previews/back.png)
   - [right.png](C:/Users/<kullanici>/Desktop/arvexai/assets/3d/previews/right.png)
   - [three-quarter-right.png](C:/Users/<kullanici>/Desktop/arvexai/assets/3d/previews/three-quarter-right.png)
   - [top.png](C:/Users/<kullanici>/Desktop/arvexai/assets/3d/previews/top.png)
   - [perspective.png](C:/Users/<kullanici>/Desktop/arvexai/assets/3d/previews/perspective.png)
   - [material-body-closeup.png](C:/Users/<kullanici>/Desktop/arvexai/assets/3d/previews/material-body-closeup.png)
   - [material-eye-closeup.png](C:/Users/<kullanici>/Desktop/arvexai/assets/3d/previews/material-eye-closeup.png)
   - [material-leaf-closeup.png](C:/Users/<kullanici>/Desktop/arvexai/assets/3d/previews/material-leaf-closeup.png)

13. **Blender-only features.** No Blender-only character shader feature remains. Existing approved Subdivision/Bevel modifiers remain editable and must be evaluated consistently during later runtime preparation. Studio area lighting, the background and AgX color management are preview setup, not character texture dependencies.

14. **Compromises before rigging.** Texel density is averaged within each atlas rather than identical across every material set: evaluated skin charts measure 329–390 pixels/Blender unit (median 351); leaf charts measure 225–234 (median 228), deliberately lower for the persistent-runtime budget. Curved UVs retain local area/angular distortion. Macro renders show some faceting in the approved seed and eye silhouettes; those meshes were not changed. Expression/gaze deformation and UV stretching remain untested because rigging and shape keys are outside this phase. Texture compression and final runtime export remain deferred.

Validation: no accidental skin/leaf overlaps at native atlas resolution, no eight-pixel-per-chart padding conflicts, 24-pixel atlas borders and 12-pixel texture edge extrusion. One skin shared-edge raster hit was numerical, with the same surface location; it was not a separate overlapping chart. Intentional seed and eye sharing is recorded. Missing texture paths, wrong color spaces, unsupported character shader nodes, duplicate vertex positions, invalid normals, non-manifold/open edges, armatures, animation and shape keys: zero. Character material count: 10. Both base and evaluated meshes were checked. Machine-readable evidence: [ARVEX_v03A_PHASE2_VALIDATION.json](C:/Users/<kullanici>/Desktop/arvexai/assets/3d/ARVEX_v03A_PHASE2_VALIDATION.json); a copy is embedded in the master.

ARVEX v0.3A PHASE 2 MATERIALS READY FOR HUMAN REVIEW.
