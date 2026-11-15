/** glTF-only compatibility cleanup. No source textures or character geometry edited. */
import { readFileSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { BufferGeometry, BufferAttribute, Vector3 } from 'three';
const file = new URL('../assets/3d/runtime/arvex.glb', import.meta.url);
const input = readFileSync(file);
const length = input.readUInt32LE(12);
const g = JSON.parse(input.subarray(20,20+length));
let bin = Buffer.from(input.subarray(28+length));
const shifted = new Set();
for (const animation of g.animations) {
  const start = Math.min(...animation.samplers.map((s) => g.accessors[s.input].min[0]));
  for (const s of animation.samplers) {
    if (shifted.has(s.input)) continue;
    const a = g.accessors[s.input]; assert.equal(a.type,'SCALAR'); assert.equal(a.componentType,5126);
    const view = g.bufferViews[a.bufferView]; const offset=(view.byteOffset??0)+(a.byteOffset??0);
    for(let i=0;i<a.count;i++) {
      const ptr=offset+i*(view.byteStride??4);
      const t=bin.readFloatLE(ptr)-start;
      bin.writeFloatLE(Math.abs(t)<1e-7 ? 0 : Math.max(0,t),ptr);
    }
    a.min=[bin.readFloatLE(offset)]; a.max=[bin.readFloatLE(offset+(a.count-1)*(view.byteStride??4))]; shifted.add(s.input);
  }
}
// Skinned primitives have identity local transforms. glTF ignores nonroot skin transforms;
// detach them at the scene root so this is unambiguous and portable (same appearance).
const skins=new Set(g.nodes.map((n,i)=>n.skin!==undefined?i:null).filter((i)=>i!==null));
for(const i of skins) {
  const node=g.nodes[i];
  assert(!node.matrix || node.matrix.every((v,j)=>Math.abs(v-(j%5===0?1:0))<1e-7));
  assert(!node.translation || node.translation.every((v)=>Math.abs(v)<1e-7));
  assert(!node.rotation || node.rotation.every((v,j)=>Math.abs(v-(j===3?1:0))<1e-7));
  assert(!node.scale || node.scale.every((v)=>Math.abs(v-1)<1e-7));
}
for(const node of g.nodes) if(node.children) node.children=node.children.filter((i)=>!skins.has(i));
for(const scene of g.scenes) scene.nodes=[...new Set([...scene.nodes,...skins])];
// Remove identical sampler/image texture references; approved PNG bytes untouched.
const unique=[], map=[], cache=new Map();
for(const texture of g.textures) {
  const key=JSON.stringify(texture);
  if(!cache.has(key)) { cache.set(key,unique.length); unique.push(texture); }
  map.push(cache.get(key));
}
for(const m of g.materials) {
  for(const info of [m.pbrMetallicRoughness?.baseColorTexture,m.pbrMetallicRoughness?.metallicRoughnessTexture,
    m.normalTexture,m.occlusionTexture,m.emissiveTexture]) if(info) info.index=map[info.index];
}
g.textures=unique;
// Blender cannot emit tangents for some bevel-created ngons. Compute fixed runtime
// tangents on already exported indexed triangles; positions/UVs/morphs remain intact.
function decode(index) {
  const a=g.accessors[index], view=g.bufferViews[a.bufferView];
  assert(!a.sparse); const width={SCALAR:1,VEC2:2,VEC3:3,VEC4:4}[a.type];
  const bytesPer=a.componentType===5126||a.componentType===5125?4:2;
  const result=a.componentType===5126?new Float32Array(a.count*width):new Uint32Array(a.count*width);
  const stride=view.byteStride??width*bytesPer, base=(view.byteOffset??0)+(a.byteOffset??0);
  for(let i=0;i<a.count;i++) for(let j=0;j<width;j++) {
    const ptr=base+i*stride+j*bytesPer;
    result[i*width+j]=a.componentType===5126?bin.readFloatLE(ptr):a.componentType===5125?bin.readUInt32LE(ptr):bin.readUInt16LE(ptr);
  }
  return new BufferAttribute(result,width);
}
let generated=0;
for(const mesh of g.meshes) for(const p of mesh.primitives) {
  if(!g.materials[p.material].normalTexture) { delete p.attributes.TANGENT; continue; }
  if(p.attributes.TANGENT!==undefined) continue;
  const geometry=new BufferGeometry();
  geometry.setAttribute('position',decode(p.attributes.POSITION));
  geometry.setAttribute('normal',decode(p.attributes.NORMAL));
  geometry.setAttribute('uv',decode(p.attributes.TEXCOORD_0));
  geometry.setIndex(decode(p.indices)); geometry.computeTangents();
  const t=geometry.attributes.tangent; const n=geometry.attributes.normal;
  const tangent=new Vector3(), normal=new Vector3(), axis=new Vector3();
  for(let i=0;i<t.count;i++) {
    tangent.fromBufferAttribute(t,i); normal.fromBufferAttribute(n,i).normalize();
    if(tangent.lengthSq()<1e-10) {
      axis.set(Math.abs(normal.x)<.9?1:0,Math.abs(normal.x)<.9?0:1,0);
      tangent.crossVectors(axis,normal).normalize();
    } else tangent.addScaledVector(normal,-tangent.dot(normal)).normalize();
    t.setXYZW(i,tangent.x,tangent.y,tangent.z,t.getW(i)<0?-1:1);
  }
  const data=Buffer.from(t.array.buffer,t.array.byteOffset,t.array.byteLength);
  const offset=bin.length; bin=Buffer.concat([bin,data]);
  const view=g.bufferViews.length; g.bufferViews.push({buffer:0,byteOffset:offset,byteLength:data.length,target:34962});
  p.attributes.TANGENT=g.accessors.length;
  g.accessors.push({bufferView:view,componentType:5126,count:t.count,type:'VEC4'});
  geometry.dispose(); generated++;
}
g.buffers[0].byteLength=bin.length;
const json=Buffer.from(JSON.stringify(g));
const jsonPad=Buffer.alloc(Math.ceil(json.length/4)*4,0x20); json.copy(jsonPad);
const output=Buffer.alloc(28+jsonPad.length+bin.length);
output.writeUInt32LE(0x46546c67,0); output.writeUInt32LE(2,4); output.writeUInt32LE(output.length,8);
output.writeUInt32LE(jsonPad.length,12); output.writeUInt32LE(0x4e4f534a,16); jsonPad.copy(output,20);
output.writeUInt32LE(bin.length,20+jsonPad.length); output.writeUInt32LE(0x004e4942,24+jsonPad.length); bin.copy(output,28+jsonPad.length);
writeFileSync(file,output);
console.log('Finalized clip times, root skin nodes, texture references, additional tangent primitives:',generated,output.length,'bytes');
