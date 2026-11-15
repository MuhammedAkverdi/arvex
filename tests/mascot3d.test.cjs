const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const ts = require('typescript');
// Test-only transpilation of the pure controllers, without browser/Vite dependencies.
require.extensions['.ts'] = (module, filename) => {
  const output = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  });
  module._compile(output.outputText, filename);
};
const THREE = require('three');
const { ArvexFaceController } = require('../src/mascot3d/ArvexFaceController.ts');
const { ArvexVisemeController } = require('../src/mascot3d/ArvexVisemeController.ts');
const { ArvexBlinkController, blinkWeights, blinkProgress } = require('../src/mascot3d/ArvexBlinkController.ts');
const { ArvexAnimationController } = require('../src/mascot3d/ArvexAnimationController.ts');
const { ArvexGazeController } = require('../src/mascot3d/ArvexGazeController.ts');
const { AudioAmplitudeLipSyncDriver } = require('../src/mascot/AudioAmplitudeLipSyncDriver.ts');
const { VISEMES, STATE_CLIPS, visualMode, resolvePresentationMode } = require('../src/mascot3d/arvex3dTypes.ts');

function faceFixture() {
  const root = new THREE.Group();
  const mesh = new THREE.Mesh(); mesh.name = 'Eyelid_Upper_L';
  const names = ['blink_L','blink_R','blink_both','blink_cover','blink_recede','mouth_open', ...VISEMES.map((v) => `viseme_${v}`)];
  mesh.morphTargetDictionary = Object.fromEntries(names.map((n,i) => [n,i]));
  mesh.morphTargetInfluences = names.map(() => 0); root.add(mesh);
  return { root, mesh, face: new ArvexFaceController(root) };
}
test('name-based morphs clamp invalid input and tolerate missing names', () => {
  const { face, mesh } = faceFixture();
  face.set('missing', 1); face.set('mouth_open', 7);
  assert.equal(mesh.morphTargetInfluences[mesh.morphTargetDictionary.mouth_open], 1);
  face.set('mouth_open', NaN);
  assert.equal(mesh.morphTargetInfluences[mesh.morphTargetDictionary.mouth_open], 0);
  face.smooth('mouth_open', 1, 1/60);
  const v = mesh.morphTargetInfluences[mesh.morphTargetDictionary.mouth_open]; assert(v > 0 && v < 1);
});
test('blink keeps eyes full-size until lids seal; closed patches retract, no red cap', () => {
  for (const p of [0, .25, .5, .75, .85]) assert.equal(blinkWeights(p).recede, 0);
  assert.equal(blinkWeights(.85).upper, 1); assert.equal(blinkWeights(.85).lower, 1);
  assert.equal(blinkWeights(1).recede, 1); assert.equal(blinkWeights(1).cover, 0);
  assert.equal(blinkWeights(0).cover, 0);
  assert.equal(blinkProgress(0), 0); assert.equal(blinkProgress(.08), 1); assert.equal(blinkProgress(.2), 0);
  let lastU = 0, lastL = 0;
  for(let p=0; p<=1; p+=.01) {
    const w=blinkWeights(p); assert(w.upper>=lastU && w.lower>=lastL); lastU=w.upper; lastL=w.lower;
  }
});
test('manual blink stages reproduce helper weights and inactive-side reset', () => {
  const { face, mesh } = faceFixture(); const blink = new ArvexBlinkController(() => .5);
  blink.update(1, 'IDLE', face, 0, 0, .5);
  assert.equal(mesh.morphTargetInfluences[mesh.morphTargetDictionary.blink_both], blinkWeights(.5).upper);
  assert.equal(mesh.morphTargetInfluences[mesh.morphTargetDictionary.blink_recede], 0);
  blink.update(2, 'IDLE', face, 0, 0, 1);
  assert.equal(mesh.morphTargetInfluences[mesh.morphTargetDictionary.blink_cover], 0);
});
test('approved blink clip restores open after leaving a frozen manual stage', () => {
  const { face, mesh, root }=faceFixture(); const index=mesh.morphTargetDictionary.blink_both;
  const clips=['ARVEX_BlinkSingle','ARVEX_BlinkDouble'].map((name)=>new THREE.AnimationClip(name,.2,[
    new THREE.NumberKeyframeTrack(`${mesh.name}.morphTargetInfluences[${index}]`,[0,.08,.2],[0,1,0]),
  ]));
  const blink=new ArvexBlinkController(()=>.5,root,clips);
  blink.update(1,'IDLE',face,0,0,1);
  assert.equal(mesh.morphTargetInfluences[index],1);
  blink.trigger(2); blink.update(2,'IDLE',face);
  blink.update(2.08,'IDLE',face); assert(mesh.morphTargetInfluences[index]>.99);
  blink.update(2.18,'IDLE',face); blink.update(2.28,'IDLE',face);
  assert.equal(mesh.morphTargetInfluences[index],0);
  assert.equal(mesh.morphTargetInfluences[mesh.morphTargetDictionary.blink_recede],0);
  blink.dispose();
});
test('visemes crossfade with bounded sum and do not double-open MBP', () => {
  const { face, mesh }=faceFixture(); const v=new ArvexVisemeController();
  v.setViseme('A'); for(let i=0;i<60;i++) v.update(1/60, .6, face);
  v.setViseme('MBP');
  for(let i=0;i<60;i++) {
    v.update(1/60, .6, face);
    assert([...v.weights.values()].reduce((a,b)=>a+b,0)<=1.000001);
  }
  assert(v.weights.get('MBP')>.999);
  assert(mesh.morphTargetInfluences[mesh.morphTargetDictionary.mouth_open]<.001);
  v.setViseme(null); for(let i=0;i<60;i++) v.update(1/60,.4,face);
  assert(Math.abs(mesh.morphTargetInfluences[mesh.morphTargetDictionary.mouth_open]-.4)<.001);
});
test('audio adds subtle viseme intensity without a second mouth-open shape', () => {
  const { face,mesh }=faceFixture(); const visemes=new ArvexVisemeController();
  visemes.setViseme('O',.6);
  for(let i=0;i<100;i++)visemes.update(1/60,.5,face);
  assert(Math.abs(visemes.weights.get('O')-.64)<.001);
  assert(mesh.morphTargetInfluences[mesh.morphTargetDictionary.mouth_open]<.001);
  visemes.setViseme('MBP',1);
  for(let i=0;i<100;i++)visemes.update(1/60,1,face);
  assert(mesh.morphTargetInfluences[mesh.morphTargetDictionary.mouth_open]<.001);
});
test('rapid state transitions reuse cached actions, retire old actions, clean up', () => {
  const root=new THREE.Object3D(); root.name='test';
  const clips=Object.values(STATE_CLIPS).map((n,i)=>new THREE.AnimationClip(n,1,[new THREE.NumberKeyframeTrack('test.position[x]',[0,1],[i,i])]));
  const controller=new ArvexAnimationController(root,clips);
  for(let i=0;i<150;i++) { controller.setMode(Object.keys(STATE_CLIPS)[i%4]); controller.update(.03); }
  controller.setMode('IDLE'); controller.update(.3);
  assert.equal(controller.activeName,'ARVEX_Idle');
  assert.equal(controller.mixer._actions.length,4);
  assert.equal(controller.mixer._actions.filter((a)=>a.isRunning()).length,1);
  controller.dispose(); assert.equal(controller.mixer._actions.length,0);
});
test('state mapping uses actual observable statuses and ERROR is safely idle', () => {
  for(const mode of Object.keys(STATE_CLIPS)) assert.equal(visualMode(mode),mode);
  assert.equal(visualMode('ERROR'),'IDLE');
});
test('gaze is clamped and smooth when mixer restores pose each frame', () => {
  const root=new THREE.Group(); const eye=new THREE.Bone(); eye.name='DEF_Eye_L'; root.add(eye);
  const gaze=new ArvexGazeController(root);
  for(let i=0;i<60;i++) { eye.quaternion.identity(); gaze.update(20,20,1/60); }
  assert(eye.quaternion.angleTo(new THREE.Quaternion())<.08);
});
test('existing audio amplitude driver remains bounded, settles, and feeds fallback mouth', () => {
  const driver=new AudioAmplitudeLipSyncDriver(); const { face,mesh }=faceFixture();
  const visemes=new ArvexVisemeController();
  driver.setAmplitude(.5);
  let time=1000;
  for(let i=0;i<120;i++) {
    const openness=driver.getMouthState(time+=1000/60).openness;
    assert(openness>=0&&openness<=.58);visemes.update(1/60,openness,face);
  }
  assert(mesh.morphTargetInfluences[mesh.morphTargetDictionary.mouth_open]>.1);
  driver.setAmplitude(0);
  for(let i=0;i<180;i++)visemes.update(1/60,driver.getMouthState(time+=1000/60).openness,face);
  assert(mesh.morphTargetInfluences[mesh.morphTargetDictionary.mouth_open]<.001);
  driver.reset();assert.equal(driver.getMouthState(time+1).openness,0);
});

test('startup presentation mode suppresses legacy 2D mascot while 3D is loading', () => {
  // 3D enabled + LOADING -> legacy Mascot not rendered (3D container rendered with empty/null Suspense)
  assert.deepEqual(resolvePresentationMode(true, 'LOADING'), { show2DFallback: false, show3DContainer: true });

  // 3D enabled + READY -> 3D rendered normally
  assert.deepEqual(resolvePresentationMode(true, 'READY'), { show2DFallback: false, show3DContainer: true });

  // 3D enabled + ERROR -> fallback Mascot rendered
  assert.deepEqual(resolvePresentationMode(true, 'ERROR'), { show2DFallback: true, show3DContainer: false });

  // 3D disabled -> fallback Mascot rendered across all states
  assert.deepEqual(resolvePresentationMode(false, 'LOADING'), { show2DFallback: true, show3DContainer: false });
  assert.deepEqual(resolvePresentationMode(false, 'READY'), { show2DFallback: true, show3DContainer: false });
  assert.deepEqual(resolvePresentationMode(false, 'ERROR'), { show2DFallback: true, show3DContainer: false });
});
