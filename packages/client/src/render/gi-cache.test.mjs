import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {expect,test} from 'vitest';
import {ModelCacheBundle,ModelCacheBundleCache,ModelCacheBundleField} from '@woosh/meep-engine/src/shade/renderer/geometry/sdf/bundle/ModelCacheBundle.js';
import {MESH_SDF_BRICK_TEXEL_COUNT} from '@woosh/meep-engine/src/shade/renderer/geometry/sdf/MESH_SDF.js';
import {ProbeClipmapSettings} from '@woosh/meep-engine/src/shade/renderer/global_illumination/probe_clipmap/ProbeClipmapSettings.js';
import {decodeGICache,encodeGICache,GI_CACHE_MANIFEST,loadGICache,shardGICache,WorldGICache} from './gi-cache.mjs';
import {ModelStore} from './model-store.mjs';

const geometryDir=resolve(import.meta.dirname,'../../public/assets/geometry');

function sampleBundle(){
  const bundle=new ModelCacheBundle();
  bundle.voxel_size=Math.fround(.125);
  bundle.max_bricks=18;
  bundle.bricks=new Uint8Array(MESH_SDF_BRICK_TEXEL_COUNT).fill(128);
  const field=new ModelCacheBundleField();
  field.origin.set([0,0,0]);
  field.voxel=Math.fround(.125);
  field.bricks.set([1,1,1]);
  field.level_count=1;
  field.two_sided=1;
  field.entries=Uint32Array.from([0]);
  field.numbered=Uint32Array.from([0]);
  field.blocks=1;
  field.table=Uint32Array.from([0]);
  bundle.fields=[field];
  const cache=new ModelCacheBundleCache();
  cache.field=0;
  cache.texels=0;
  cache.codes.set([1,2,3]);
  bundle.caches=[cache];
  return bundle;
}

test('GI cache encoding, sharding and loading round-trip and reject revision mismatches',async()=>{
  const bundle=sampleBundle();
  const encoded=encodeGICache({
    revision:'rev-a',
    fieldByFile:new Map([['cloth-0.meep',0]]),
    cacheMaterials:['cloth'],
    bundle,
  });
  const {meta,shards}=shardGICache(encoded,{revision:'rev-a',bundle,shardBytes:64});
  expect(meta.parts.length).toBeGreaterThan(1);
  const files=new Map([[GI_CACHE_MANIFEST,new TextEncoder().encode(JSON.stringify(meta))]]);
  for(const shard of shards)files.set(shard.file,shard.bytes);
  const read=async file=>{const bytes=files.get(file);if(!bytes)throw new Error(`Missing ${file}`);return bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength);};

  const loaded=await loadGICache({revision:'rev-a'},read);
  expect(loaded.revision).toBe('rev-a');
  expect(loaded.fieldByFile.get('cloth-0.meep')).toBe(0);
  expect(loaded.cacheMaterials).toEqual(['cloth']);
  expect(loaded.bundle.brick_count).toBe(1);
  expect(loaded.bundle.fields[0].two_sided).toBe(1);

  await expect(loadGICache({revision:'rev-b'},read)).rejects.toThrow(/revision/i);
  expect(()=>decodeGICache(encoded,'rev-b')).toThrow(/revision/i);
});

test('WorldGICache uploads the bundle once, pins every field with its authored sidedness, and releases on dispose',()=>{
  const bundle=sampleBundle();
  const cache={revision:'rev-a',fieldByFile:new Map([['cloth-0.meep',0]]),cacheMaterials:['cloth'],bundle};
  const geometry={id:'geo-cloth'};
  const record={index:7,geometry};
  const clothMaterial={id:3};
  const added=[],acquired=[],released=[];
  let uploadedArgs=null;
  const sdf={
    voxel_size:0,
    max_bricks:0,
    configure(voxelSize,maxBricks){this.voxel_size=voxelSize;this.max_bricks=maxBricks;},
    upload_bundle(b,records,materials,deduplicate){uploadedArgs={b,records,materials,deduplicate};return records.filter(Boolean).length;},
    acquire(rec,twoSided){acquired.push({rec,twoSided});},
    release(rec,twoSided){released.push({rec,twoSided});},
  };
  const sceneContext={
    geometries:{
      sdf,
      add(g){added.push(g);return true;},
      get_metadata(g){return g===geometry?record:undefined;},
    },
  };
  const installed=WorldGICache.install({
    cache,
    sceneContext,
    probeClipmap:new ProbeClipmapSettings(),
    materials:{cloth:clothMaterial},
    geometriesByFile:new Map([['cloth-0.meep',geometry]]),
  });
  expect(added).toEqual([geometry]);
  expect(uploadedArgs).toEqual({b:bundle,records:[record],materials:[clothMaterial],deduplicate:false});
  expect(acquired).toEqual([{rec:record,twoSided:true}]);
  expect(installed.stats).toEqual({uploaded:1,fields:1,caches:1,bricks:1});
  installed.dispose();
  expect(released).toEqual([{rec:record,twoSided:true}]);
});

test('shipped pre-baked GI artifacts match the geometry manifest and cover every authored mesh chunk',async()=>{
  const manifest=JSON.parse(await readFile(resolve(geometryDir,'manifest.json'),'utf8'));
  const read=async file=>{const buf=await readFile(resolve(geometryDir,file));return buf.buffer.slice(buf.byteOffset,buf.byteOffset+buf.byteLength);};
  const loaded=await loadGICache(manifest,read);
  const defaults=new ProbeClipmapSettings();
  expect(loaded.bundle.voxel_size).toBe(Math.fround(defaults.mesh_sdf_voxel_size));
  expect(loaded.bundle.max_bricks).toBe(defaults.mesh_sdf_max_bricks);
  expect(loaded.bundle.brick_count).toBeGreaterThan(10000);
  expect(loaded.bundle.fields.length).toBeGreaterThan(200);
  expect(loaded.bundle.caches.length).toBeGreaterThan(200);
  expect(loaded.bundle.caches.some(c=>c.texels!==0&&c.presence.length>0)).toBe(true);
  const chunks=Object.values(manifest.models).flat();
  for(const chunk of chunks){
    expect(loaded.fieldByFile.has(chunk.file)).toBe(true);
  }
});

test('WorldGICache rejects mismatched ProbeClipmapSettings and ModelStore preloads inactive models into its resident cache',async()=>{
  const bundle=sampleBundle();
  const mismatched=new ProbeClipmapSettings();
  mismatched.mesh_sdf_voxel_size=.25;
  const sdf={voxel_size:0,max_bricks:0,configure(v,m){this.voxel_size=v;this.max_bricks=m;}};
  expect(()=>WorldGICache.install({
    cache:{revision:'rev-a',fieldByFile:new Map(),cacheMaterials:['cloth'],bundle},
    sceneContext:{geometries:{sdf}},
    probeClipmap:mismatched,
    materials:{},
    geometriesByFile:new Map(),
  })).toThrow(/do not match renderer/i);

  const manifest=JSON.parse(await readFile(resolve(geometryDir,'manifest.json'),'utf8'));
  const subset={models:{sword:manifest.models.sword,arrow:manifest.models.arrow}};
  let reads=0;
  const store=new ModelStore({
    manifest:subset,
    materials:new Proxy({},{get:()=>({})}),
    residentCache:true,
    read:async file=>{reads++;const buf=await readFile(resolve(geometryDir,file));return buf.buffer.slice(buf.byteOffset,buf.byteOffset+buf.byteLength);},
  });
  await store.load('sword');
  await store.preloadAll();
  expect(store.models.has('sword')).toBe(true);
  expect(store.models.has('arrow')).toBe(false);
  expect(store.cached.has('arrow')).toBe(true);
  const byFile=store.geometriesByFile();
  for(const chunk of [...subset.models.sword,...subset.models.arrow]){
    expect(byFile.has(chunk.file)).toBe(true);
  }
  const readsAfterPreload=reads;
  await store.load('arrow');
  expect(reads).toBe(readsAfterPreload);
  expect(store.models.has('arrow')).toBe(true);
});
