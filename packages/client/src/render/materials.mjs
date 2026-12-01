import {StandardShadeMaterial} from '@woosh/meep-engine/src/shade/renderer/material/StandardShadeMaterial.js';
import {ShadeDrawSide} from '@woosh/meep-engine/src/shade/renderer/material/ShadeDrawSide.js';
import {ShadeTexture} from '@woosh/meep-engine/src/shade/renderer/texture/ShadeTexture.js';
import {ShadeImage} from '@woosh/meep-engine/src/shade/renderer/texture/source/ShadeImage.js';
import {ColorSpace} from '@woosh/meep-engine/src/shade/renderer/texture/ColorSpace.js';
import {DUNGEON_MATERIALS} from '@old-circle/game/world/dungeons.mjs';

const PALETTE={stone:[.36,.37,.30],stoneLight:[.52,.50,.39],stoneDark:[.20,.24,.22],grass:[.22,.31,.12],grassLight:[.39,.43,.19],bark:[.14,.12,.085],leaf:[.10,.21,.12],leafLight:[.20,.29,.13],brass:[.48,.31,.12],iron:[.20,.23,.24],cloth:[.065,.095,.10],leather:[.12,.07,.035],ember:[1,.37,.06],magic:[.20,.57,.76],bone:[.63,.60,.48],sand:[.48,.32,.19],snow:[.61,.70,.73],ice:[.34,.52,.59],skin:[.34,.22,.15],lining:[.018,.022,.02]};

/**
 * Builds the canonical PBR material table shared by runtime rendering and
 * offline GI surface-cache baking so pre-baked surface channels match exactly.
 */
export async function createWorldMaterials(ground){
  const materials={};
  for(const [key,color] of Object.entries({...PALETTE,bronze:[.43,.27,.12],timber:[.24,.15,.075],...Object.fromEntries(Object.entries(DUNGEON_MATERIALS).map(([name,spec])=>[name,spec.color]))})){
    const m=new StandardShadeMaterial();m.diffuse_color.set(...color);m.roughness_factor=key==='iron'?.43:key==='brass'?.38:.92;m.metallic_factor=key==='iron'?.7:key==='brass'?.78:0;
    if(key==='ember')m.emissive_factor.set(4,1,.08);if(key==='magic')m.emissive_factor.set(.02,.17,.25);
    materials[key]=m;
  }
  // Hoods and shoulder cowls are open cloth shells shared by player and enemy outfits.
  materials.cloth.draw_side=ShadeDrawSide.Double;
  for(const [name,color] of Object.entries({grass:[.16,.24,.075],grassLight:[.30,.34,.12],grassDark:[.075,.13,.055],grassDry:[.24,.22,.105],fernLeaf:[.12,.20,.085]})){
    materials[name]??=new StandardShadeMaterial();materials[name].diffuse_color.set(...color);materials[name].roughness_factor=.92;
  }
  materials.path=new StandardShadeMaterial();materials.path.diffuse_color.set(.28,.29,.23);
  materials.glassLeaf=new StandardShadeMaterial();materials.glassLeaf.diffuse_color.set(.12,.23,.27);
  materials.landscape=ground.material;
  materials.cloak=new StandardShadeMaterial();
  materials.limestone=new StandardShadeMaterial();
  const textures={};
  for(const name of ['stone','ground','bark','stone-normal','ground-normal','bark-normal']){
    const response=await fetch(`/assets/textures/${name}.png`);if(!response.ok)throw new Error(`Missing texture ${name}`);
    const image=ShadeImage.fromImageBitmap(await createImageBitmap(await response.blob()));
    image.color_space=name.endsWith('-normal')?ColorSpace.None:ColorSpace.SRGB;
    textures[name]=ShadeTexture.from(image);
  }
  for(const name of ['stone','stoneLight','stoneDark','sand','snow','ice'])materials[name].texture_albedo=textures.stone;
  for(const name of ['grass','grassLight','path'])materials[name].texture_albedo=textures.ground;
  materials.bark.texture_albedo=textures.bark;
  for(const name of ['stone','stoneLight','stoneDark','sand','snow','ice'])materials[name].texture_normal=textures['stone-normal'];
  materials.landscape.texture_normal=textures['ground-normal'];materials.bark.texture_normal=textures['bark-normal'];
  for(const name of ['iron','brass','bronze','timber','leather','cloth','cloak','limestone',...Object.keys(DUNGEON_MATERIALS)]){
    const material=materials[name];material.roughness_factor=1;material.metallic_factor=['iron','brass','bronze'].includes(name)?1:0;
    for(const [suffix,channel] of [['','albedo'],['-normal','normal'],['-orm','orm']]){
      const texture=(DUNGEON_MATERIALS[name]?.texture??name)+suffix;
      if(!textures[texture]){
        const response=await fetch(`/assets/textures/${texture}.png`);if(!response.ok)throw new Error(`Missing material ${texture}`);
        const image=ShadeImage.fromImageBitmap(await createImageBitmap(await response.blob()));
        image.color_space=suffix?ColorSpace.None:ColorSpace.SRGB;
        textures[texture]=ShadeTexture.from(image);
      }
      material[`texture_${channel}`]=textures[texture];
    }
  }
  return materials;
}
