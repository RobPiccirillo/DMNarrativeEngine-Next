import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash,randomUUID } from 'node:crypto';

const authorities=new Map();
const freezes=new Map();
const residualScope=new AsyncLocalStorage();
const coreFamilies=new Set(['state','npcs','locations','enemy-instances','mod-enemies-instances','drafts','acceptance','archive','archive.index']);
const conflict=code=>{ throw Object.assign(new Error(code),{ code,statusCode:409 }); };
const routed=selected=>selected.selection==='sqlite' || selected.legacyAdapter;
function sourceFile(file) {
    const directory=path.dirname(path.resolve(file)),authority=authorities.get(directory),name=path.basename(file),id=name.split('.')[0];
    if(!authority || !/^[a-zA-Z0-9_-]+$/.test(id) || !name.startsWith(id+'.')) return null;
    const family=name===id+'.json'?'metadata':name.slice(id.length+1).replace(/\.(?:json|md)$/,'');
    return { directory,authority,id,family };
}
export function assertCheckedOrdinaryWrite(directory,id) {
    const authority=authorities.get(path.resolve(directory));
    if(!authority || !routed(authority.resolve(id))) return false;
    const scope=residualScope.getStore();
    if(!scope || scope.id!==id || scope.directory!==path.resolve(directory)) conflict('checked-legacy-write-token-required');
    authority.assertCheckedLegacyWrite(id,scope.token); return true;
}
export function readCampaignRemainder(file) {
    const source=sourceFile(file);
    if(!source || !routed(source.authority.resolve(source.id)) || coreFamilies.has(source.family)) return { handled:false };
    return { handled:true,value:source.authority.readFamily(source.id,source.family) };
}
export function writeCampaignRemainder(file,value) {
    const source=sourceFile(file);
    if(!source || !routed(source.authority.resolve(source.id))) return false;
    if(coreFamilies.has(source.family)) conflict('legacy-core-access-retired');
    commitRemainder(source,value);
    return true;
}
function commitRemainder(source,value) {
    assertCheckedOrdinaryWrite(source.directory,source.id);
    const scope=residualScope.getStore(),hex=createHash('sha256').update(JSON.stringify([scope.requestId,source.family,scope.sequence++])).digest('hex').slice(0,32),requestId=[hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-');
    const result=source.authority.saveCollectionSync(source.id,{ requestId,family:source.family,value },scope.token);
    if(result.saveToken) { scope.token=result.saveToken; scope.changed=true; }
}
export function readCanonicalArchiveIndex(file) {
    const source=sourceFile(file);
    if(!source || source.family!=='archive.index' || !routed(source.authority.resolve(source.id))) return { handled:false };
    return { handled:true,value:source.authority.archiveIndex(source.id) };
}
export function readCanonicalArchiveScenes(file,ids) {
    const source=sourceFile(file);
    if(!source || source.family!=='archive' || !routed(source.authority.resolve(source.id))) return { handled:false };
    return { handled:true,value:source.authority.readScenes(source.id,ids) };
}
export function readCanonicalArchiveStatus(file) {
    const source=sourceFile(file);
    if(!source || source.family!=='archive' || !routed(source.authority.resolve(source.id))) return { handled:false };
    return { handled:true,value:source.authority.storyStatus(source.id) };
}
export function createCanonicalArchiveExport(file) {
    const source=sourceFile(file);
    if(!source || source.family!=='archive' || !routed(source.authority.resolve(source.id))) return { handled:false };
    return { handled:true,value:source.authority.exportStory(source.id) };
}
export function writeCanonicalArchiveAnnotations(file,entries) {
    const source=sourceFile(file),projection=readCanonicalArchiveIndex(file);
    if(!projection.handled) return false;
    const fields=['sceneId','acceptanceCommandId','revisionId','contentHash'];
    if(!Array.isArray(entries) || entries.length!==projection.value.length || new Set(entries.map(row=>row.sceneId)).size!==entries.length) conflict('archive-index-core-replacement-rejected');
    const remainders=entries.map(row=>{
        const current=projection.value.find(value=>value.sceneId===row.sceneId);
        if(!current || Object.hasOwn(row,'compatibilityRef') || fields.some(field=>Object.hasOwn(row,field)!==Object.hasOwn(current,field) || row[field]!==current[field])) conflict('archive-index-core-replacement-rejected');
        return { compatibilityRef:row.sceneId,...Object.fromEntries(Object.entries(row).filter(([key])=>!fields.includes(key))) };
    });
    commitRemainder(source,remainders); return true;
}
export function legacyRemainderRequestScope(directory) {
    return (req,res,next)=>{
        let token; try { token=JSON.parse(decodeURIComponent(req.get('X-Phase3-State-Token') ?? '')); } catch { /* The checked sink rejects a missing token. */ }
        const scope={ directory:path.resolve(directory),id:req.params.id,token,requestId:req.get('X-Campaign-Operation') ?? randomUUID(),sequence:0,changed:false },json=res.json.bind(res);
        res.json=value=>{ if(scope.changed && res.statusCode<400) res.set('X-Phase3-State-Token',encodeURIComponent(JSON.stringify(scope.token))); return json(value); };
        return residualScope.run(scope,next);
    };
}
export function registerCampaignFreeze(directory,freeze) {
    const key=path.resolve(directory);
    if (freezes.has(key)) throw new Error('duplicate-campaign-freeze');
    freezes.set(key,freeze);
    return ()=>{ if(freezes.get(key)===freeze) freezes.delete(key); };
}
export function assertCampaignFileMutation(file) {
    const directory=path.dirname(path.resolve(file)),freeze=freezes.get(directory),id=path.basename(file).split('.')[0];
    if(freeze && /^[a-zA-Z0-9_-]+$/.test(id)) freeze.assertWrite(id);
    const source=sourceFile(file);
    if(source) {
        const selected=source.authority.resolve(source.id);
        if(selected.adopted && ['frozen','recovery'].includes(selected.gate)) conflict('core-readiness-closed');
        if(selected.selection==='sqlite' || selected.legacyAdapter) conflict(coreFamilies.has(source.family)?'legacy-core-access-retired':'original-source-frozen');
    }
    assertLegacyCoreFile(file);
}
/** Server composition supplies one router per physical campaign directory. */
export function registerCoreAuthority(directory,authority) {
    const key=path.resolve(directory);
    if (authorities.has(key)) throw new Error('duplicate-core-authority-router');
    authorities.set(key,authority);
    return ()=>{ if (authorities.get(key)===authority) authorities.delete(key); };
}
export function assertLegacyCoreFile(file) {
    const directory=path.dirname(path.resolve(file)),authority=authorities.get(directory);
    if (!authority) return;
    const match=path.basename(file).match(/^([a-zA-Z0-9_-]+)(\.(?:state|npcs|locations|enemy-instances|mod-enemies-instances|drafts|acceptance)\.json|\.archive\.(?:md|index\.json))$/);
    if (match) authority.assertLegacyCoreAccess(match[1]);
}
