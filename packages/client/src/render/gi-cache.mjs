import {BinaryBuffer} from '@woosh/meep-engine/src/core/binary/BinaryBuffer.js';
import {model_cache_bundle_read} from '@woosh/meep-engine/src/shade/renderer/geometry/sdf/bundle/model_cache_bundle_read.js';
import {model_cache_bundle_write} from '@woosh/meep-engine/src/shade/renderer/geometry/sdf/bundle/model_cache_bundle_write.js';

export const GI_CACHE_MANIFEST='gi-caches.json';
export const GI_CACHE_VERSION=1;
export const GI_CACHE_SHARD_BYTES=16*1024*1024;

/**
 * Wraps a Morton-sorted Meep ModelCacheBundle (Model SDFs + Model Surface Caches)
 * with its geometry manifest revision and chunk/material index tables.
 */
export function encodeGICache({revision,fieldByFile,cacheMaterials,bundle}){
  const raw=model_cache_bundle_write(bundle);
  const entries=fieldByFile instanceof Map?[...fieldByFile.entries()]:Object.entries(fieldByFile);
  const buffer=new BinaryBuffer();
  buffer.writeUint32(GI_CACHE_VERSION);
  buffer.writeUTF8String(revision);
  buffer.writeUint32(entries.length);
  for(const [file,fieldIndex] of entries){
    buffer.writeUTF8String(file);
    buffer.writeUint32(fieldIndex);
  }
  buffer.writeUint32(cacheMaterials.length);
  for(const material of cacheMaterials)buffer.writeUTF8String(material);
  buffer.writeUint32(raw.byteLength);
  buffer.writeBytes(raw,0,raw.byteLength);
  buffer.trim();
  return new Uint8Array(buffer.data);
}

/** Splits an encoded GI cache archive into fixed-size shards and a small manifest. */
export function shardGICache(bytes,{revision,bundle,shardBytes=GI_CACHE_SHARD_BYTES}){
  const parts=[],shards=[];
  for(let offset=0,index=0;offset<bytes.byteLength;offset+=shardBytes,index++){
    const file=`gi-caches-${index}.bin`;
    parts.push(file);
    shards.push({file,bytes:bytes.subarray(offset,Math.min(bytes.byteLength,offset+shardBytes))});
  }
  const meta={
    version:GI_CACHE_VERSION,
    revision,
    voxelSize:bundle.voxel_size,
    maxBricks:bundle.max_bricks,
    fields:bundle.fields.length,
    caches:bundle.caches.length,
    bricks:bundle.brick_count,
    bytes:bytes.byteLength,
    parts,
  };
  return {meta,shards};
}

/**
 * Decodes a shipped GI cache archive and checks its geometry revision.
 */
export function decodeGICache(bytes,expectedRevision=null){
  const view=bytes instanceof Uint8Array?bytes:new Uint8Array(bytes);
  const buffer=new BinaryBuffer();
  buffer.fromArrayBuffer(view.buffer.slice(view.byteOffset,view.byteOffset+view.byteLength));
  const version=buffer.readUint32();
  if(version!==GI_CACHE_VERSION)throw new Error(`Unsupported GI cache version ${version}`);
  const revision=buffer.readUTF8String();
  if(expectedRevision&&revision!==expectedRevision)throw new Error('GI cache needs rebuilding for this geometry revision');
  const fileCount=buffer.readUint32();
  const fieldByFile=new Map();
  for(let i=0;i<fileCount;i++){
    const file=buffer.readUTF8String();
    const fieldIndex=buffer.readUint32();
    fieldByFile.set(file,fieldIndex);
  }
  const cacheCount=buffer.readUint32();
  const cacheMaterials=[];
  for(let i=0;i<cacheCount;i++)cacheMaterials.push(buffer.readUTF8String());
  const rawLength=buffer.readUint32();
  const raw=new Uint8Array(rawLength);
  buffer.readBytes(raw,0,rawLength);
  const bundle=model_cache_bundle_read(raw);
  if(cacheMaterials.length!==bundle.caches.length)throw new Error('GI cache material index length mismatch');
  for(const fieldIndex of fieldByFile.values()){
    if(fieldIndex>=bundle.fields.length)throw new Error(`GI cache field index ${fieldIndex} out of range`);
  }
  return {revision,fieldByFile,cacheMaterials,bundle};
}

/** Reads and reassembles the sharded GI cache through the geometry cache reader. */
export async function loadGICache(manifest,read){
  const metaBytes=await read(GI_CACHE_MANIFEST);
  const meta=JSON.parse(new TextDecoder().decode(metaBytes));
  if(meta.version!==GI_CACHE_VERSION)throw new Error(`Unsupported GI cache manifest version ${meta.version}`);
  if(manifest?.revision&&meta.revision!==manifest.revision){
    throw new Error('GI cache needs rebuilding for this geometry revision');
  }
  const chunks=await Promise.all(meta.parts.map(async part=>new Uint8Array(await read(part))));
  const total=chunks.reduce((sum,chunk)=>sum+chunk.byteLength,0);
  if(total!==meta.bytes)throw new Error(`GI cache size mismatch: expected ${meta.bytes}, got ${total}`);
  const merged=new Uint8Array(total);
  let offset=0;
  for(const chunk of chunks){merged.set(chunk,offset);offset+=chunk.byteLength;}
  return {meta,...decodeGICache(merged,manifest?.revision??null)};
}

/**
 * Installs a pre-baked ModelCacheBundle once on startup and holds each uploaded
 * geometry field resident so LOD streaming never triggers runtime SDF bakes.
 */
export class WorldGICache {
  static install({cache,sceneContext,probeClipmap,materials,geometriesByFile}){
    const gpuGeometry=sceneContext.geometries;
    const sdf=gpuGeometry.sdf;
    const {bundle,fieldByFile,cacheMaterials}=cache;
    sdf.configure(probeClipmap.mesh_sdf_voxel_size,probeClipmap.mesh_sdf_max_bricks);
    if(bundle.voxel_size!==Math.fround(sdf.voxel_size)||bundle.max_bricks!==sdf.max_bricks){
      throw new Error(`GI cache settings (${bundle.voxel_size}, ${bundle.max_bricks}) do not match renderer (${sdf.voxel_size}, ${sdf.max_bricks})`);
    }
    const records=new Array(bundle.fields.length).fill(null);
    for(const [file,fieldIndex] of fieldByFile){
      if(records[fieldIndex]!==null)continue;
      const geometry=geometriesByFile.get(file);
      if(!geometry)continue;
      gpuGeometry.add(geometry);
      records[fieldIndex]=gpuGeometry.get_metadata(geometry)??null;
    }
    const resolvedMaterials=cacheMaterials.map(name=>materials[name]??null);
    const uploaded=sdf.upload_bundle(bundle,records,resolvedMaterials,false);
    const holds=[];
    for(let f=0;f<records.length;f++){
      const record=records[f];
      if(!record)continue;
      const twoSided=bundle.fields[f].two_sided===1;
      sdf.acquire(record,twoSided);
      holds.push({record,twoSided});
    }
    return new WorldGICache(sdf,holds,{
      uploaded,
      fields:bundle.fields.length,
      caches:bundle.caches.length,
      bricks:bundle.brick_count,
    });
  }
  constructor(sdf,holds,stats){
    this.sdf=sdf;
    this.holds=holds;
    this.stats=stats;
  }
  dispose(){
    for(const {record,twoSided} of this.holds)this.sdf.release(record,twoSided);
    this.holds.length=0;
  }
}
