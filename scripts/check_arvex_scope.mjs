import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, relative } from 'node:path';
import assert from 'node:assert/strict';
const root=process.cwd(), backup=join(root,'.tools/v03b-backup-before');
const hash=(path)=>createHash('sha256').update(readFileSync(path)).digest('hex');
const list=(dir)=>readdirSync(dir,{withFileTypes:true}).flatMap((e)=>e.isDirectory()?list(join(dir,e.name)):[join(dir,e.name)]);
const unchanged=[];
for(const directory of ['electron','shared','src/audio','src/mascot','src/assets','reference','assets/3d/textures','assets/3d/previews']) {
  for(const file of list(join(backup,directory))) {
    const path=relative(backup,file); assert.equal(hash(join(root,path)),hash(file),`Protected file changed: ${path}`);unchanged.push(path);
  }
}
for(const path of ['assets/3d/arvex_master.blend','src/components/Mascot.tsx','src/components/DebugOverlay.tsx',
  'src/components/StatusIndicator.tsx','src/devBridge.ts','src/main.tsx','tests/memory.test.cjs','tests/languageMode.test.cjs','tests/realMemoryAcceptance.cjs',
  'scripts/dev.mjs','.env']) {
  assert.equal(hash(join(root,path)),hash(join(backup,path)),`Protected file changed: ${path}`);unchanged.push(path);
}
const changed=[];const added=[];
for(const directory of ['src','scripts','tests','assets/3d/runtime']) {
  for(const file of list(join(root,directory))) {
    if(file.includes('__pycache__'))continue;
    const path=relative(root,file);
    try { if(hash(file)!==hash(join(backup,path)))changed.push(path); } catch {added.push(path);}
  }
}
for(const path of ['package.json','package-lock.json','index.html','src/styles.css','vite.config.mts','assets/3d/arvex_runtime_export.blend']) {
  try { if(hash(join(root,path))!==hash(join(backup,path)))changed.push(path); } catch {added.push(path);}
}
const normalize=(paths)=>[...new Set(paths.map((p)=>p.replaceAll('\\','/')))];
const report={canonicalSha256:hash(join(root,'assets/3d/arvex_master.blend')),
  protectedFilesVerified:unchanged.length,protectedFiles:normalize(unchanged),changed:normalize(changed),added:normalize(added)};
writeFileSync(join(root,'assets/3d/runtime/scope-validation.json'),JSON.stringify(report,null,2));
console.log(JSON.stringify({...report,protectedFiles:undefined},null,2));
