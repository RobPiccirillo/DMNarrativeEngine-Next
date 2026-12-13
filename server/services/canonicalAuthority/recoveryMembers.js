import fs from 'node:fs';
import path from 'node:path';
import { assetReferences } from '../../lib/legacyAssetReferences.js';
import { canonical,digest,hash,fail } from '../../repositories/live/value.js';
import { verifyRecoveryEvidence } from '../canonicalAdoption/recoveryEvidence.js';
import { readRestoredGenerationAsset,generationAssetLocation } from './generationAssets.js';
import { createStorageCatalog } from '../canonicalAdoption/storageCatalog.js';

function inside(root,relative) {
    if(typeof relative!=='string' || relative.includes('\\') || relative.includes(':') || relative.split('/').some(value=>!value || value==='.' || value==='..')) fail('unsafe-recovery-member');
    let current=path.resolve(root);
    if(fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) fail('recovery-member-symlink');
    for(const part of relative.split('/')) { current=path.join(current,part); if(fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) fail('recovery-member-symlink'); }
    return current;
}
function files(root,prefix='') {
    if(!fs.existsSync(root) || fs.lstatSync(root).isSymbolicLink()) fail('missing-generation-recovery-closure');
    return fs.readdirSync(root,{ withFileTypes:true }).sort((a,b)=>a.name.localeCompare(b.name)).flatMap(entry=>{
        const file=inside(root,entry.name),relative=prefix+entry.name;
        if(entry.isDirectory()) return files(file,relative+'/');
        if(!entry.isFile() || /\.(?:tmp|partial)$/.test(entry.name)) fail('unresolved-generation-recovery-member');
        return [{ path:relative,bytes:fs.readFileSync(file) }];
    });
}
/** One frozen generation, including source evidence and assets added after adoption. */
export function collectLiveRecoveryMembers({ dataRoot,storageKey,generationRoot,portable,catalogEntry,remainders,recovery,assetRoots={},deletionSources }) {
    verifyRecoveryEvidence(path.join(generationRoot,'evidence'));
    const tombstones=(createStorageCatalog(dataRoot).read()?.tombstones ?? []).filter(row=>row.storageKey===storageKey);
    const members=[{ path:'campaign.json',bytes:Buffer.from(canonical(portable)) },{ path:'catalog.json',bytes:Buffer.from(canonical({ format:'live-campaign-catalog-member-v1',entry:catalogEntry,tombstones })) },...files(path.join(generationRoot,'legacy'),'legacy/'),...files(path.join(generationRoot,'evidence'),'evidence/')];
    const references=new Set([...assetReferences(remainders),...recovery.assetReferences()]),state=recovery.state(),ownerRoot=path.join(generationRoot,'legacy-owner');
    if(deletionSources!==undefined) {
        if(!Array.isArray(deletionSources)) fail('invalid-deletion-source-evidence');
        const names=new Set(),originalLegacy=state.control[0].stage==='legacy' && !state.legacyAdapter,sourceIndex=[];
        for(const source of deletionSources) {
            if(typeof source.name!=='string' || !source.name.startsWith(storageKey+'.') || !/^[a-zA-Z0-9_.-]+$/.test(source.name) || names.has(source.name) || !Buffer.isBuffer(source.bytes)) fail('invalid-deletion-source-evidence');
            names.add(source.name); const member='evidence/deletion-owner/files/'+source.name;
            members.push({ path:member,bytes:source.bytes }); sourceIndex.push({ name:source.name,member,bytes:source.bytes.length,hash:hash(source.bytes) });
            if(originalLegacy) for(const reference of assetReferences(source.name.endsWith('.json')?JSON.parse(source.bytes.toString('utf8')):source.bytes.toString('utf8'),!source.name.endsWith('.json'))) references.add(reference);
        }
        members.push({ path:'evidence/deletion-owner/index.json',bytes:Buffer.from(canonical({ format:'deletion-owner-source-v1',campaignId:state.campaign,incarnation:state.storage.incarnation,generation:state.storage.generation,role:originalLegacy?'current-legacy-owner':'frozen-global-evidence',sources:sourceIndex })) });
    }
    if(state.legacyAdapter || fs.existsSync(ownerRoot)) {
        const ownerMembers=files(ownerRoot,'legacy-owner/');
        const ownerStorageKey=catalogEntry.legacyStorageKey ?? storageKey;
        for(const suffix of ['.state.json','.drafts.json']) if(!ownerMembers.some(member=>member.path==='legacy-owner/'+ownerStorageKey+suffix)) fail('missing-adopted-legacy-owner-member');
        for(const member of ownerMembers) {
            if(member.path.endsWith('.json')) for(const reference of assetReferences(JSON.parse(member.bytes.toString('utf8')))) references.add(reference);
            else if(member.path.endsWith('.md')) for(const reference of assetReferences(member.bytes.toString('utf8'),true)) references.add(reference);
        }
        members.push(...ownerMembers);
    }
    const assets=[],objects=new Map(),parentBackupDigest=recovery.restoredAssetSource?.();
    for(const reference of [...references].sort()) {
        const location=generationAssetLocation({ generationRoot,parentBackupDigest,storageKey,reference }),root=location.group==='portraits'?assetRoots.portraits:dataRoot;
        const restored=readRestoredGenerationAsset({ generationRoot,parentBackupDigest,storageKey,reference });
        if(!root && !restored) fail('asset-root-required');
        const file=root?inside(root,location.relative):null,bytes=restored?.bytes ?? (file && fs.existsSync(file)?fs.readFileSync(file):null);
        if(!bytes && location.required) fail('required-live-asset-missing');
        const checksum=bytes?hash(bytes):null,member=checksum?'objects/'+checksum:null;
        if(bytes) objects.set(member,bytes);
        assets.push({ reference,member,hash:checksum,bytes:bytes?.length ?? 0,required:location.required });
    }
    members.push(...[...objects].map(([member,bytes])=>({ path:member,bytes })),{ path:'assets-manifest.json',bytes:Buffer.from(canonical({ format:'live-assets-v1',assets })) });
    return { members,digest:digest(members.map(member=>({ path:member.path,hash:hash(member.bytes) }))) };
}
