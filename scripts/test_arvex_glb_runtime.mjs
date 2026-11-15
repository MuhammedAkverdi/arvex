/** Independent Three.js geometry/animation tests on the actual GLB. No Blender.
 * Node has no browser image decoder: test plugin substitutes 1px DataTextures only
 * for these numerical tests. Embedded PNG decoding is tested in the real browser.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { AnimationMixer, LoopOnce, DataTexture, Vector3, Box3, Quaternion } from 'three';

const path = new URL('../assets/3d/runtime/', import.meta.url);
const bytes = readFileSync(new URL('arvex.glb',path));
const loader = new GLTFLoader();
loader.register(() => ({ name: 'ARVEX_NUMERIC_TEST_TEXTURE_PLACEHOLDER', loadTexture: () => Promise.resolve(new DataTexture(new Uint8Array([255,255,255,255]),1,1)) }));
const gltf = await loader.parseAsync(bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength),'');
const root = gltf.scene; const meshes=[];
root.traverse((o)=>{if(o.isMesh) meshes.push(o);});
function morph(name,value) {
  for(const mesh of meshes) {
    const index=mesh.morphTargetDictionary?.[name]; if(index!==undefined) mesh.morphTargetInfluences[index]=value;
  }
}
function resetMorphs() {for(const mesh of meshes) mesh.morphTargetInfluences?.fill(0);}
function matrices() {
  root.updateMatrixWorld(true);
  for(const mesh of meshes) if(mesh.isSkinnedMesh) mesh.skeleton.update();
}
const point=new Vector3();
function inspectVertices(label) {
  matrices(); let count=0; const box=new Box3();
  for(const mesh of meshes) for(let i=0;i<mesh.geometry.attributes.position.count;i++) {
    mesh.getVertexPosition(i,point); point.applyMatrix4(mesh.matrixWorld);
    assert([point.x,point.y,point.z].every(Number.isFinite),`${label}: nonfinite vertex`);
    assert(point.length()<8,`${label}: exploded vertex`); box.expandByPoint(point); count++;
  }
  return {count,bounds:[box.min.toArray(),box.max.toArray()]};
}
const mixer=new AnimationMixer(root); const results={clips:[],morphTests:0,blinkSamples:0,loopChecks:[],footChecks:[],textureDecode:'Browser only; Node uses explicit test-only 1px texture placeholders'};
const feet=meshes.filter((m)=>/^Foot_[LR]/.test(m.name));
function footVertices() {
  matrices(); const values=[];
  for(const mesh of feet) for(let i=0;i<mesh.geometry.attributes.position.count;i++) {
    mesh.getVertexPosition(i,point); point.applyMatrix4(mesh.matrixWorld); values.push(point.clone());
  }
  return values;
}
for(const clip of gltf.animations.filter((a)=>!a.name.startsWith('ARVEX_Blink'))) {
  mixer.stopAllAction(); const action=mixer.clipAction(clip); action.setLoop(LoopOnce,1); action.clampWhenFinished=true; action.play();
  mixer.setTime(0); const firstFoot=footVertices(); const firstBones={};
  root.traverse((o)=>{if(o.isBone) firstBones[o.name]=[o.position.clone(),o.quaternion.clone(),o.scale.clone()];});
  let footDrift=0,minY=Infinity;
  for(let i=0;i<=30;i++) {
    mixer.setTime(clip.duration*i/30); inspectVertices(`${clip.name}:${i}`);
    const feet=footVertices(); feet.forEach((p,j)=>{footDrift=Math.max(footDrift,p.distanceTo(firstFoot[j]));minY=Math.min(minY,p.y);});
  }
  results.footChecks.push({clip:clip.name,maxVertexDriftMm:footDrift*1000,minGroundYmm:minY*1000});
  if(clip.name!=='ARVEX_Acknowledge') {
    let positionError=0,scaleError=0,angleError=0;
    root.traverse((o)=>{if(o.isBone) {const f=firstBones[o.name];positionError=Math.max(positionError,o.position.distanceTo(f[0]));scaleError=Math.max(scaleError,o.scale.distanceTo(f[2]));angleError=Math.max(angleError,o.quaternion.angleTo(f[1]));}});
    assert(positionError<1e-5&&scaleError<1e-5&&angleError<.001,`${clip.name} seam`);
    results.loopChecks.push({clip:clip.name,positionError,scaleError,angleError});
  }
  for(const name of ['blink_both','mouth_open','mouth_smile','mouth_frown','brow_up_L','brow_up_R','brow_down_L','brow_down_R','cheek_up',
    ...['sil','A','E','I','O','U','MBP','FV','L','SZ','CH'].map((v)=>`viseme_${v}`)]) {
    for(const value of [.25,.5,.75,1]) {resetMorphs();morph(name,value);inspectVertices(`${clip.name}:${name}:${value}`);results.morphTests++;}
  }
  resetMorphs(); morph('mouth_smile',1);morph('cheek_up',1);inspectVertices('cheek+smile');
  results.clips.push({name:clip.name,duration:clip.duration});
}
resetMorphs(); mixer.stopAllAction();
for(const name of ['ARVEX_BlinkSingle','ARVEX_BlinkDouble']) {
  const clip=gltf.animations.find((a)=>a.name===name);assert(clip);
  for(const gaze of ['center','left','up']) {
    mixer.stopAllAction();resetMorphs();
    const idle=mixer.clipAction(gltf.animations.find((c)=>c.name==='ARVEX_Idle')).play();
    const action=mixer.clipAction(clip).setLoop(LoopOnce,1);action.clampWhenFinished=true;action.play();
    for(let sample=0;sample<=120;sample++) {
      idle.reset();action.reset();mixer.setTime(clip.duration*sample/120);
      root.traverse((o)=>{
        if(o.isBone && /^DEF_Eye_[LR]$/.test(o.name)) {
          const axis=gaze==='left'?new Vector3(0,1,0):new Vector3(1,0,0);
          const offset=new Quaternion().setFromAxisAngle(axis,gaze==='center'?0:gaze==='left'?-.055:-.045);
          const parent=o.parent.getWorldQuaternion(new Quaternion());
          o.quaternion.premultiply(parent.clone().invert().multiply(offset).multiply(parent));
        }
      });
      inspectVertices(`${name}:${gaze}:${sample}`);results.blinkSamples++;
      for(const mesh of meshes) {
        if(!/^(Eye_|Iris_|Pupil_)/.test(mesh.name))continue;
        // Original approved blink shapes are no-op; helper is uniform translation.
        for(const attr of mesh.geometry.morphAttributes.position??[]) {
          let first=null;
          for(let i=0;i<attr.count;i++) {
            point.fromBufferAttribute(attr,i);
            if(!first)first=point.clone();
            assert(point.distanceTo(first)<1e-5,`${name}:${mesh.name}: eye shrink/nonuniform morph`);
          }
        }
      }
    }
  }
  results.clips.push({name,duration:clip.duration});
}
mixer.stopAllAction();mixer.uncacheRoot(root);
results.neutral=inspectVertices('neutral');
writeFileSync(new URL('three-runtime-validation.json',path),JSON.stringify(results,null,2));
console.log(JSON.stringify(results,null,2));
