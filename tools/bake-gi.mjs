import {createRequire} from 'node:module';
import {spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import {mkdtemp,readdir,readFile,rename,rm,unlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {decodeGICache,GI_CACHE_MANIFEST,shardGICache} from '../packages/client/src/render/gi-cache.mjs';

const root=resolve(import.meta.dirname,'..');
const clientRoot=resolve(root,'packages/client');
const geometryDir=resolve(clientRoot,'public/assets/geometry');
const clientRequire=createRequire(new URL('../packages/client/package.json',import.meta.url));
const {createServer}=await import('file:///'+clientRequire.resolve('vite').replaceAll('\\','/'));

function findBrowser(){
  const candidates=[
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  ].filter(Boolean);
  for(const candidate of candidates)if(existsSync(candidate))return candidate;
  throw new Error('Set CHROME_PATH to a Chromium-based browser with WebGPU support.');
}

async function writeChanged(path,bytes){
  const next=Buffer.from(bytes);let current;
  try{current=await readFile(path);}catch(error){if(error.code!=='ENOENT')throw error;}
  if(current?.equals(next))return;
  const temporary=`${path}.${process.pid}.tmp`;
  try{
    await writeFile(temporary,next);
    for(let attempt=0;;attempt++){
      try{await rename(temporary,path);break;}
      catch(error){if(attempt===6||!['EBUSY','EPERM','EACCES','UNKNOWN'].includes(error.code))throw error;await delay(50*(attempt+1));}
    }
  }finally{await unlink(temporary).catch(error=>{if(error.code!=='ENOENT')throw error;});}
}

const BAKE_HTML=`<!doctype html><meta charset="utf-8"><canvas id="view" width="64" height="64"></canvas><script type="module" src="/__bake-gi.mjs"></script>`;

const BAKE_SCRIPT=`
import {BinaryBuffer} from '@woosh/meep-engine/src/core/binary/BinaryBuffer.js';
import {EntityComponentDataset} from '@woosh/meep-engine/src/engine/ecs/EntityComponentDataset.js';
import {Transform64} from '@woosh/meep-engine/src/engine/ecs/transform/Transform64.js';
import {PerspectiveCamera} from '@woosh/meep-engine/src/shade/renderer/camera/PerspectiveCamera.js';
import {MeshletGeometry} from '@woosh/meep-engine/src/shade/renderer/geometry/MeshletGeometry.js';
import {MeshletGeometrySerializationAdapter} from '@woosh/meep-engine/src/shade/renderer/geometry/MeshletGeometrySerializationAdapter.js';
import {MESH_SDF_BAKE_BUDGET_MAX} from '@woosh/meep-engine/src/shade/renderer/geometry/sdf/GPUGeometrySDFManager.js';
import {MeshSDFState} from '@woosh/meep-engine/src/shade/renderer/geometry/sdf/MESH_SDF.js';
import {Renderer} from '@woosh/meep-engine/src/shade/renderer/Renderer.js';
import {RendererConfiguration} from '@woosh/meep-engine/src/shade/renderer/RendererConfiguration.js';
import {Scene} from '@woosh/meep-engine/src/shade/renderer/scene/Scene.js';
import {ShadeIndirectLightingMode} from '@woosh/meep-engine/src/shade/renderer/ShadeIndirectLightingMode.js';
import {WorldGround} from '/src/render/ground.mjs';
import {createWorldMaterials} from '/src/render/materials.mjs';
import {encodeGICache} from '/src/render/gi-cache.mjs';

const postLog = async (level, message) => {
  await fetch('/__bake-gi/log', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({level, message})});
};

async function run() {
  const started = performance.now();
  const canvas = document.getElementById('view');
  const context = canvas.getContext('webgpu');
  if (!context) throw new Error('WebGPU context unavailable in headless browser');

  const configuration = new RendererConfiguration();
  configuration.indirect_lighting_mode = ShadeIndirectLightingMode.ScreenProbes;
  configuration.probe_clipmap.mesh_sdf_bake_budget = MESH_SDF_BAKE_BUDGET_MAX;
  configuration.probe_clipmap.surface_bake_budget = 4096;
  configuration.feature_shadows_enabled = false;
  configuration.feature_ssao_enabled = false;
  configuration.feature_taa_enabled = false;
  configuration.feature_bloom_enabled = false;
  configuration.feature_automatic_exposure_enabled = false;

  const renderer = new Renderer();
  await renderer.initialize({context, configuration});
  renderer.resize(64, 64);

  const camera = new PerspectiveCamera();
  camera.near = 0.1;
  camera.far = 200;
  camera.aspect = 1;

  const scene = new Scene();
  scene.atmosphere.enabled = false;
  scene.dataset = new EntityComponentDataset();
  scene.dataset.registerComponentType(Transform64);
  const sceneContext = renderer.scenes.obtain(scene);

  const manifest = await fetch('/assets/geometry/manifest.json').then(r => r.json());
  const ground = new WorldGround();
  await ground.start();
  const materials = await createWorldMaterials(ground);

  const chunks = Object.values(manifest.models).flat();
  await postLog('info', 'Decoding ' + chunks.length + ' meshlet chunks...');

  const decoded = new Array(chunks.length);
  let cursor = 0;
  await Promise.all(Array.from({length: 8}, async () => {
    while (cursor < chunks.length) {
      const idx = cursor++;
      const chunk = chunks[idx];
      const response = await fetch('/assets/geometry/' + chunk.file);
      if (!response.ok) throw new Error('Missing geometry ' + chunk.file);
      const buffer = new BinaryBuffer();
      buffer.fromArrayBuffer(await response.arrayBuffer());
      const geometry = new MeshletGeometry();
      new MeshletGeometrySerializationAdapter().deserialize(buffer, geometry);
      decoded[idx] = {chunk, geometry};
    }
  }));

  // Attach every authored chunk once so ProbeClipmapSceneHolds acquires its SDF and surface cache.
  const entries = [];
  for (let i = 0; i < decoded.length; i++) {
    const {chunk, geometry} = decoded[i];
    const material = materials[chunk.material];
    if (!material) throw new Error('Unknown material ' + chunk.material + ' on ' + chunk.file);
    const entity = scene.dataset.createEntity();
    const transform = new Transform64();
    transform.updateMatrix();
    scene.dataset.addComponentToEntity(entity, transform);
    sceneContext.rows.attach_mesh(entity, geometry, material, false, true);
    entries.push({entity, file: chunk.file, materialName: chunk.material, material, geometry});
  }

  // First frame creates the clipmap/holds and commits every mesh row and BLAS tree.
  renderer.render(camera, scene, 1 / 60);
  await renderer.graphics.device.queue.onSubmittedWorkDone();

  const holds = sceneContext.brick_clipmap.holds;
  const sdf = sceneContext.geometries.sdf;
  if (!holds) throw new Error('Brick clipmap holds were not initialized');

  const recordById = new Map();
  const fieldByFile = new Map();
  const records = [];
  const cacheMap = new Map();
  const caches = [];
  const cacheMaterials = [];

  for (const entry of entries) {
    const record = sceneContext.geometries.get_metadata(entry.geometry);
    if (!record) throw new Error('Missing GPU geometry metadata for ' + entry.file);
    let fieldIndex = recordById.get(record.index);
    if (fieldIndex === undefined) {
      fieldIndex = records.length;
      recordById.set(record.index, fieldIndex);
      records.push(record);
    }
    fieldByFile.set(entry.file, fieldIndex);

    const cacheId = holds.surface_cache_of(record, entry.material);
    if (cacheId === undefined) throw new Error('Missing surface cache for ' + entry.file + ' (' + entry.materialName + ')');
    if (!cacheMap.has(cacheId)) {
      cacheMap.set(cacheId, caches.length);
      caches.push(cacheId);
      cacheMaterials.push(entry.materialName);
    }
  }

  await postLog('info', 'Baking ' + records.length + ' unique model SDFs and ' + caches.length + ' surface caches...');

  for (let frame = 0; frame < 2000; frame++) {
    renderer.render(camera, scene, 1 / 60);
    await renderer.graphics.device.queue.onSubmittedWorkDone();
    await new Promise(resolve => setTimeout(resolve, 0));

    let fieldsReady = 0;
    for (let i = 0; i < records.length; i++) {
      if (sdf.state_of(records[i]) === MeshSDFState.Resident) fieldsReady++;
    }
    let cachesReady = 0;
    for (let i = 0; i < caches.length; i++) {
      if (sdf.surfaces.is_resident(caches[i])) cachesReady++;
    }
    if (frame % 15 === 0 || (fieldsReady === records.length && cachesReady === caches.length)) {
      await postLog('info', 'frame ' + frame + ': SDFs ' + fieldsReady + '/' + records.length + ' · surface caches ' + cachesReady + '/' + caches.length + ' (baking ' + sdf.baking_count + ', queued ' + sdf.queued_count + ')');
    }
    if (fieldsReady === records.length && cachesReady === caches.length && sdf.baking_count === 0 && sdf.queued_count === 0 && !sdf.surfaces.has_pending_bake) {
      break;
    }
  }

  for (const record of records) {
    if (sdf.state_of(record) !== MeshSDFState.Resident) {
      throw new Error('Timed out waiting for SDF bake of geometry ' + record.index);
    }
  }
  for (const cacheId of caches) {
    if (!sdf.surfaces.is_resident(cacheId)) {
      throw new Error('Timed out waiting for surface cache ' + cacheId);
    }
  }

  await renderer.graphics.device.queue.onSubmittedWorkDone();
  await postLog('info', 'Exporting Morton-sorted ModelCacheBundle...');
  const bundle = await sdf.export_bundle(records, caches, true);
  const encoded = encodeGICache({revision: manifest.revision, fieldByFile, cacheMaterials, bundle});
  const elapsed = ((performance.now() - started) / 1000).toFixed(1);
  await postLog('info', 'Exported ' + bundle.fields.length + ' SDFs, ' + bundle.caches.length + ' surface caches, ' + bundle.brick_count + ' unique bricks (' + (encoded.byteLength / 1048576).toFixed(2) + ' MiB) in ' + elapsed + ' s.');

  const upload = await fetch('/__bake-gi/result', {method: 'POST', headers: {'Content-Type': 'application/octet-stream'}, body: encoded});
  if (!upload.ok) throw new Error('Failed to upload GI cache result: ' + upload.status);
}

run().catch(async error => {
  await postLog('error', error?.stack || String(error));
});
`;

const manifest=JSON.parse(await readFile(resolve(geometryDir,'manifest.json'),'utf8'));
let resolveResult,rejectResult,completed=false;
const finished=new Promise((resolve,reject)=>{resolveResult=resolve;rejectResult=reject;});

const bakePlugin={
  name:'old-circle-bake-gi',
  configureServer(server){
    server.middlewares.use(async(req,res,next)=>{
      if(req.url==='/__bake-gi'){
        res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});
        res.end(BAKE_HTML);
        return;
      }
      if(req.url==='/__bake-gi.mjs'){
        const transformed=await server.transformRequest('/__bake-gi.mjs');
        res.writeHead(200,{'Content-Type':'text/javascript; charset=utf-8'});
        res.end(transformed?.code??BAKE_SCRIPT);
        return;
      }
      if(req.url==='/__bake-gi/log'&&req.method==='POST'){
        const parts=[];for await(const chunk of req)parts.push(chunk);
        const {level,message}=JSON.parse(Buffer.concat(parts).toString('utf8'));
        if(level==='error'){console.error(message);rejectResult(new Error(message));}
        else console.log(message);
        res.writeHead(204);res.end();
        return;
      }
      if(req.url==='/__bake-gi/result'&&req.method==='POST'){
        const parts=[];for await(const chunk of req)parts.push(chunk);
        res.writeHead(204);res.end();
        completed=true;
        resolveResult(Buffer.concat(parts));
        return;
      }
      next();
    });
  },
  resolveId(id){if(id==='__bake-gi.mjs'||id==='/__bake-gi.mjs')return '\0__bake-gi.mjs';},
  load(id){if(id==='\0__bake-gi.mjs')return BAKE_SCRIPT;},
};

const server=await createServer({
  root:clientRoot,
  configFile:resolve(clientRoot,'vite.config.mjs'),
  logLevel:'error',
  server:{host:'127.0.0.1',port:0,strictPort:false},
  plugins:[bakePlugin],
});
await server.listen();
const address=server.httpServer.address();
const url=`http://127.0.0.1:${address.port}/__bake-gi`;
const browserPath=findBrowser();
const profileDir=await mkdtemp(join(tmpdir(),'old-circle-bake-gi-'));

const browser=spawn(browserPath,[
  '--headless=new',
  '--enable-unsafe-webgpu',
  '--ignore-gpu-blocklist',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-background-timer-throttling',
  '--disable-renderer-backgrounding',
  `--user-data-dir=${profileDir}`,
  url,
],{stdio:['ignore','pipe','pipe'],windowsHide:true});

let stderr='';
browser.stderr.on('data',chunk=>{stderr+=chunk.toString('utf8');});
browser.on('exit',code=>{
  if(!completed)rejectResult(new Error(`Headless browser exited with code ${code}\n${stderr.slice(-1000)}`));
});

const timeoutControl=new AbortController();
try{
  const timeout=delay(300000,undefined,{signal:timeoutControl.signal}).then(()=>{throw new Error('GI bake timed out after 300s');});
  const bytes=await Promise.race([finished,timeout]);
  timeoutControl.abort();
  const decoded=decodeGICache(bytes,manifest.revision);
  const expectedFiles=Object.values(manifest.models).flat().map(chunk=>chunk.file);
  for(const file of expectedFiles){
    if(!decoded.fieldByFile.has(file))throw new Error(`Baked GI cache is missing ${file}`);
  }
  const {meta,shards}=shardGICache(bytes,{revision:manifest.revision,bundle:decoded.bundle});
  const kept=new Set(meta.parts);
  for(const shard of shards)await writeChanged(resolve(geometryDir,shard.file),shard.bytes);
  await writeChanged(resolve(geometryDir,GI_CACHE_MANIFEST),JSON.stringify(meta));
  for(const entry of await readdir(geometryDir)){
    if(/^gi-caches(?:-\d+)?\.bin$/.test(entry)&&!kept.has(entry)){
      await unlink(resolve(geometryDir,entry)).catch(e=>{if(e.code!=='ENOENT')throw e;});
    }
  }
  console.log(`Wrote ${meta.parts.length} GI cache shards (${meta.fields} SDFs, ${meta.caches} surface caches, ${meta.bricks} bricks, ${(meta.bytes/1048576).toFixed(2)} MiB).`);
}finally{
  timeoutControl.abort();
  browser.kill();
  await server.close();
  await rm(profileDir,{recursive:true,force:true}).catch(()=>{});
}
