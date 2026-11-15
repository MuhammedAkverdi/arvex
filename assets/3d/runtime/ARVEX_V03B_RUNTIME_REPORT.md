# ARVEX v0.3B Runtime Integration Report

Status: production GLB export and the first React Three Fiber runtime integration are implemented and ready for human acceptance testing. This report records the state found at handoff and the final verification performed afterward.

## 1. Current state discovered at handoff

- The workspace is not a Git checkout (`git status` and `git diff` report that no `.git` directory is present), so repository history/diff inspection is unavailable.
- The previous v0.3B implementation was present under `src/mascot3d/`, `assets/3d/runtime/`, `scripts/`, and `tests/`.
- The canonical Blender source was present and its SHA-256 matched the recovery copy: `2ea2ce430f6b82bc7e4e136eb36af6a1c5f23376d6b5a05614258e781b083f81`.
- The recovery backup is at `.tools/v03b-backup-before/` and includes the pre-runtime project state, including the canonical source and `.env`.

## 2. Work already present and completed in this continuation

The export, runtime controllers, fallback path, CSP texture fix, validation scripts, and focused tests were already present. I verified the actual GLB and source hashes, reran the static checks, reran the project test suite, reran the independent Khronos validation, and added this handoff report. No Blender production work was repeated.

The canonical `assets/3d/arvex_master.blend` was not written during v0.3B. Export-only work lives in `assets/3d/arvex_runtime_export.blend` and the GLB pipeline artifacts.

## 3. Export strategy

Blender 4.5.14 LTS was used to inspect the approved master and bake an export copy. The GLB contains the approved evaluated mesh, a DEF-only runtime skeleton, approved morph targets, approved Actions, and glTF-compatible PBR materials. Authoring controls, MCH bones, controller meshes, constraints, and debug helpers are omitted from the runtime file.

The export copy freezes the neutral angle-selected mouth bevel edge set to a bevel-weight attribute with `LIMIT_METHOD=WEIGHT` and `clamp_overlap=false`. This is an export-only topology-stability fix: the canonical mouth modifier and source file are unchanged. The export assertion confirms that Basis and all exported mouth targets use the same 400 vertices and 402 polygons; combined morphs do not reevaluate the bevel.

## 4. GLB path and size

- Output: `assets/3d/runtime/arvex.glb`
- Bytes: 11,026,996 (about 11.03 MB / 10.52 MiB)
- SHA-256: `58b773268d064e118ea12b7d9727353e1561cbb6d75dab8b2433d7dd8019de74`
- The GLB is self-contained: no external buffer or image URI is required.

## 5. Vertex and triangle counts

- Approved fixed-topology Blender export vertices: 41,233
- GLB vertices after normal/UV/material splits: 52,060
- Triangles: 81,610
- Mesh objects: 47
- Material primitives/draws: 51
- Triangle count is unchanged from the approved source evaluation.

The two vertex figures describe different levels of representation; the larger GLB number is an indexed glTF attribute split, not additional character geometry.

## 6. Exported bones

The runtime skin contains 23 deformation bones:

`DEF_Body`, `DEF_UpperBody`, `DEF_UpperArm_L`, `DEF_Forearm_L`, `DEF_Hand_L`, `DEF_Eye_L`, `DEF_Brow_L`, `DEF_UpperArm_R`, `DEF_Forearm_R`, `DEF_Hand_R`, `DEF_Eye_R`, `DEF_Brow_R`, `DEF_Leaf_Master`, `DEF_Leaf_A`, `DEF_Leaf_B`, `DEF_Leaf_C`, `DEF_Leaf_D`, `DEF_Thigh_L`, `DEF_Shin_L`, `DEF_Foot_L`, `DEF_Thigh_R`, `DEF_Shin_R`, `DEF_Foot_R`.

## 7. Exported animation clips

The seven clips remain separate in the GLB:

| Clip | Duration |
| --- | ---: |
| `ARVEX_Idle` | 8.0 s |
| `ARVEX_Listening` | 4.0 s |
| `ARVEX_Thinking` | 5.0 s |
| `ARVEX_SpeakingBase` | 3.0 s |
| `ARVEX_BlinkSingle` | 0.20 s |
| `ARVEX_BlinkDouble` | 0.60 s |
| `ARVEX_Acknowledge` | 0.80 s |

State and acknowledge clips contain baked deformation-bone TRS channels. Blink clips contain morph-weight channels and remain independent of the state mixer. Clip sampler times were rebased to zero after export.

## 8. Exported morph targets and blink helpers

The GLB contains the 24 approved face/viseme names plus the two Phase 5B technical blink helpers:

`blink_L`, `blink_R`, `blink_both`, `mouth_open`, `mouth_smile`, `mouth_frown`, `mouth_wide`, `mouth_narrow`, `brow_up_L`, `brow_up_R`, `brow_down_L`, `brow_down_R`, `cheek_up`, `viseme_sil`, `viseme_A`, `viseme_E`, `viseme_I`, `viseme_O`, `viseme_U`, `viseme_MBP`, `viseme_FV`, `viseme_L`, `viseme_SZ`, `viseme_CH`, `blink_recede`, and `blink_cover`.

The approved blink Actions are used directly at runtime. The developer stage controls use the approved Phase 5B contour-following coverage/recession mapping; they do not introduce a new red-disc blink design. The eye geometry remains full-size until the lids are sealed, with late recession only after the eye is mostly occluded.

## 9. Materials and textures

The GLB has 12 PBR materials and 11 embedded, deduplicated PNG images. The source texture files and packed canonical materials were not recompressed or downscaled.

Materials include body strawberry, leaves, leaf ribs, warm beige seeds, cream sclera, olive iris, pupil gloss, catchlights, brow trim, mouth inner, eyelid crease, and the retained buried legacy eyelid compatibility material. Metallic is zero for organic surfaces. The export uses base color, roughness, normal, and standard glTF-compatible material inputs; it does not depend on Blender-only shader effects.

Texture dimensions are recorded in `ARVEX_GLTF_VALIDATION.md`. The approximate RGBA8-plus-mipmap GPU texture budget is 69.67 MiB, excluding geometry, morph storage, environment, and render buffers.

## 10. Independent GLB validation

`npm run validate:3d` and the independent Node validation completed against the actual output file.

- Khronos glTF Validator: 0 errors, 0 warnings, 30 informational unused-object notices.
- Internal structural checks: passed for GLB header/bin bounds, accessor bounds, valid image/buffer/material references, skin indices, fixed morph vertex counts, required names, seven clips, DEF-only joints, and absence of CTRL/MCH/SHAPE authoring objects.
- Actual Three.js parse/runtime checks: passed for 400 morph cases, 726 blink samples, center/left/up gaze samples, finite skinned bounds, loop endpoints, and foot-contact drift checks.
- The Three.js Node texture loader uses a 1-pixel placeholder because Node has no browser PNG decoder; embedded image decoding and visual material parity were checked in the browser runtime separately.

Detailed machine-readable outputs are in `khronos-validation.json`, `runtime-inspection.json`, `three-runtime-validation.json`, and `export-manifest.json`.

## 11. React Three Fiber package/version decision

The existing React version is 19.3.0. The runtime uses:

- `three` 0.186.0
- `@react-three/fiber` 9.4.0
- `@types/three` 0.186.0
- `gltf-validator` 2.0.0-dev.3.10 for development validation

`@react-three/drei` was not added because the runtime does not need it. Existing dependency versions were preserved; no broad upgrade was performed.

## 12. Runtime state mapping and crossfades

`src/mascot3d/arvex3dTypes.ts` defines the renderer-facing visual state. The application’s observable status maps as follows:

| Application status | Runtime clip |
| --- | --- |
| `IDLE` | `ARVEX_Idle` |
| `LISTENING` | `ARVEX_Listening` |
| `THINKING` | `ARVEX_Thinking` |
| `SPEAKING` | `ARVEX_SpeakingBase` |
| error state | safe visual `IDLE` plus 2D fallback if the model failed |

`ArvexAnimationController` caches one action per state, crossfades over approximately 240 ms, stops retired actions, and disposes the mixer on unmount. The acknowledge action is a short additive one-shot. Root motion is not used.

## 13. Random blink implementation

`ArvexBlinkController` uses the exported `ARVEX_BlinkSingle` and `ARVEX_BlinkDouble` clips on a separate mixer. The scheduled interval is randomized across 2.5–6 seconds, occasionally extended to 6–8 seconds, with a low-probability double blink. Speaking multiplies the interval by 1.2 and caps it at 8 seconds. Blinks are independent of the state animation and have no Electron timer yet.

The controller resets the approved blink morph/helper weights before switching from manual developer stages to a production clip, preventing a frozen closed test stage from leaving the eyes closed.

## 14. Gaze implementation

`ArvexGazeController` applies damped offsets to the exported `DEF_Eye_L` and `DEF_Eye_R` pivots after the state mixer restores the baked pose. Inputs are clamped to normalized `gazeX/gazeY` values and converted to modest local yaw/pitch limits of approximately ±0.055 and ±0.045 radians. This preserves the approved look and avoids grotesque eye rotation. The developer panel exposes sliders; mouse tracking is intentionally not implemented in this phase.

## 15. Viseme controller

`ArvexVisemeController` discovers morphs by name through `ArvexFaceController`, clamps values, and crossfades the developer/test viseme API. It keeps one dominant viseme with bounded blending. The API supports `sil`, `A`, `E`, `I`, `O`, `U`, `MBP`, `FV`, `L`, `SZ`, and `CH`. No speech-to-phoneme recognizer was added; real viseme driving remains a later runtime phase.

## 16. Audio-amplitude fallback

The existing `AudioAmplitudeLipSyncDriver` and audio path were left intact. The 3D scene reads its already-filtered mouth openness each frame. If a test viseme is active, amplitude adds only a small intensity contribution for open articulations. Otherwise the amplitude drives `mouth_open`. Closure visemes such as `sil`, `MBP`, and `FV` do not receive generic jaw opening, preventing a double-opening artifact.

## 17. Real application state hookups

The 3D renderer consumes the existing observable application status. Microphone/listening, processing/thinking when the service reports it, and output playback/speaking are not inferred from a new audio heuristic. The existing PCM player, shared AudioContext, jitter buffer, fades, barge-in, Gemini Live connection, Achird voice, language behavior, and Second Brain code were not rewritten.

The initial runtime does not claim phoneme-perfect live lip sync. The live speech path currently provides the approved SpeakingBase performance plus the existing output-amplitude fallback; developer visemes are available through the test panel.

## 18. 2D fallback

`Arvex3D.tsx` is wrapped in a React error boundary and Suspense. Model load states are `LOADING`, `READY`, `ERROR`, and `2D`. A failed GLB or missing texture returns to the existing animated 2D mascot without taking down the rest of the application. `VITE_USE_3D_MASCOT=false` disables 3D at startup, and the developer panel can toggle 2D/3D during development.

The CSP allows the embedded GLB image blob URLs needed for browser texture decoding. Missing textures are treated as a controlled load failure rather than silently displaying a white character.

## 19. Model load time and performance evidence

The native Electron review produced a real short sample of approximately 344 ms GLB load time and 143.8 FPS over a 0.5-second LISTENING measurement, with 51 draw calls and 81,610 triangles. The continuation live-preview run produced repeated approximately 0.5-second samples over more than 30 seconds across IDLE, LISTENING, and SPEAKING, ranging from about 37.9 to 69.2 FPS with the same 51 draws and 81,610 triangles; the browser GLB load diagnostic was 424 ms on the first load and 242 ms after a reload. These are environment/display-dependent observations, not a sustained hardware benchmark or a GTX 1650 certification.

No sustained multi-state GPU benchmark was completed in this handoff. Human acceptance should observe several seconds of each state, crossfades, blink, and speech on the target machine.

The production Vite build completes with one expected warning that the lazy 3D chunk is about 945 kB minified / 252 kB gzip. The 2D-first application bundle remains separate and substantially smaller.

## 20. Files currently changed or added

The exact protected-file and scope inventory is in `scope-validation.json`. The six existing source/config files intentionally changed are:

`src/App.tsx`, `src/styles.css`, `package.json`, `package-lock.json`, `index.html`, and `vite.config.mts`.

New runtime source files are the nine files in `src/mascot3d/`. New export/validation/test scripts are in `scripts/`, with focused tests in `tests/mascot3d.test.cjs`. New runtime assets are `assets/3d/runtime/arvex.glb`, its validation/manifests, and the noncanonical `assets/3d/arvex_runtime_export.blend`. This report is the final documentation addition.

No Electron, shared, audio, memory, language, or original 2D mascot implementation files were changed. The canonical `.blend` remains byte-identical to the recovery backup.

## 21. Tests and final checks

The final check set completed successfully:

- `npm run lint` — passed.
- `npm run typecheck` — passed for renderer and Electron TypeScript projects.
- `npm run build` — passed; only the documented large lazy-chunk warning remains.
- `npm test` — 30 passed, 0 failed: the existing memory/language tests plus 10 focused v0.3B controller tests.
- `npm run validate:3d` — passed with 0 Khronos errors and 0 warnings.
- `scripts/test_arvex_glb_runtime.mjs` — passed independent Three.js morph, blink, gaze, loop, bounds, and foot-contact checks.
- Scope/hash verification — 97 protected files unchanged; canonical master hash matches the backup.

The package audit reports pre-existing tooling-chain vulnerabilities (12 total in the checked environment: 11 high and 1 critical). No audit upgrade or unrelated dependency remediation was performed in this scoped runtime task.

## 22. Exact human acceptance steps

From a normal Windows terminal in `C:\Users\<kullanici>\Desktop\arvexai`:

1. Run `npm run dev`.
2. Confirm the 3D character reaches `MODEL: READY`, has textured body/leaves/eyes, and begins calm `ARVEX_Idle` motion.
3. Leave the app running for several seconds and confirm random single blinks are natural; trigger developer Single and Double blink once each.
4. Use the development panel to select `IDLE`, `LISTENING`, `THINKING`, and `SPEAKING`; verify crossfades and no action accumulation.
5. Test gaze X/Y at center, left, right, up, and down. Confirm the eyes remain sane and smoothly damped.
6. Test each developer viseme, mouth amplitude, and the emotion controls. Confirm visemes remain bounded and amplitude does not double-open closed visemes.
7. Toggle the developer 2D fallback and return to 3D. To test automatic fallback in development, use `?test3dLoadFailure=1` or temporarily disable 3D with `VITE_USE_3D_MASCOT=false`; confirm the original mascot remains usable.
8. With real credentials/configuration, speak to ARVEX. Confirm the existing microphone path enters `LISTENING`, processing enters `THINKING` when observable, response playback enters `SPEAKING`, and the mouth responds to real output amplitude.
9. While speaking, verify blink and gaze remain sane, then confirm return to `IDLE` after playback.
10. Confirm there is no new click/buzz/dither, barge-in regression, language regression, memory regression, crash, or sustained stutter. Check the compact diagnostic panel and console performance line.

The browser preview can visually verify rendering and developer controls, but it cannot replace a real Electron microphone/Gemini acceptance run. The previous native Electron observation verified loading and a short LISTENING sample; full end-to-end human voice acceptance remains intentionally pending.

## 23. Known limitations before acceptance

- Full human microphone/Gemini response acceptance has not been claimed by automation.
- Phoneme-perfect live viseme recognition is not implemented; the first runtime pass uses the existing amplitude fallback and a developer viseme API.
- Runtime lighting uses efficient standard PBR and AgX settings and is an approximation of the Blender studio render, not a pixel-identical renderer.
- The export intentionally bakes control-rig results to deformation bones and applies the mouth bevel stability fix only in the export copy.
- Thirty Khronos informational unused-object notices remain; there are no errors or warnings. Optional attribute pruning can wait until after visual parity acceptance.
- The retained legacy buried eyelid material/helper structure remains for approved blink compatibility.
- Sustained FPS, memory behavior, and all-state performance on the user’s exact GPU still require human observation.

## Evidence files

- [GLB validation report](ARVEX_GLTF_VALIDATION.md)
- [Khronos validator output](khronos-validation.json)
- [Three.js runtime validation](three-runtime-validation.json)
- [Export manifest](export-manifest.json)
- [Scope/hash validation](scope-validation.json)

ARVEX v0.3B READY FOR HUMAN ACCEPTANCE TEST — WAITING FOR USER VALIDATION.
