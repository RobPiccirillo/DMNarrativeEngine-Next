import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { assertOwnedLease } from '../../lib/dataDirectoryLease.js';
import { readStrictJson,publishDurable } from '../../lib/durablePublication.js';
import { withCampaignLock } from '../../lib/writeLock.js';
import { createStorageCatalog } from '../canonicalAdoption/storageCatalog.js';
import { initializeEmptyCanonical } from '../../repositories/live/GenesisRepository.js';
import { inspectRecoveryState } from '../../repositories/live/BackupRepository.js';
import { acquireCampaignOperationLease } from './campaignOperationLease.js';
import { verifyLiveBackup } from './backup.js';
import { proveLiveRecoveryArtifact } from './isolatedProof.js';
import { publishEmptyGenesisReadiness } from './readiness.js';
import { canonical,digest,fail } from '../../repositories/live/value.js';
import { createGenerationDelete } from './generationDelete.js';

/** Explicit new-campaign initialization. Historical imports use adoption. */
export function createEmptyCampaignLifecycle({ dataRoot,lifetimeLease,authority,freeze,enabled=false,boundary=()=>{} }) {
    const root=path.resolve(dataRoot),catalog=createStorageCatalog(root);
    const owned=()=>assertOwnedLease(lifetimeLease,root,'application-server');
    function inside(...parts) {
        let file=root;
        if(fs.lstatSync(root).isSymbolicLink()) fail('empty-campaign-root-symlink');
        for(const part of parts) {
            if(typeof part!=='string' || !/^[a-zA-Z0-9_.-]+$/.test(part) || part==='.' || part==='..') fail('unsafe-empty-campaign-path');
            file=path.join(file,part); if(fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) fail('empty-campaign-symlink');
        }
        return file;
    }
    function location(id,requestId) {
        if(typeof id!=='string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(id) || typeof requestId!=='string' || !/^[a-f0-9-]{36}$/.test(requestId)) fail('invalid-empty-campaign-operation');
        return { work:inside('authority','empty-campaign-operations',id,requestId),file:inside('authority','empty-campaign-operations',id,requestId,'operation.json') };
    }
    function read(file) {
        const value=readStrictJson(file); if(!value) return null;
        const { digest:checksum,...body }=value;
        if(body.format!=='new-empty-campaign-operation-v1' || digest(body)!==checksum) fail('empty-campaign-recovery-required'); return body;
    }
    const save=(file,body)=>{ publishDurable(file,Buffer.from(canonical({ ...body,digest:digest(body) }))); return body; };
    function assertNoLegacy(id,allowSharedAssets=false) {
        const directory=inside('campaigns');
        if(fs.existsSync(directory) && fs.readdirSync(directory,{ withFileTypes:true }).some(entry=>entry.name.startsWith(id+'.') || entry.name===id && !(allowSharedAssets && entry.isDirectory() && !entry.isSymbolicLink()))) fail('new-empty-requires-absent-legacy-source');
        if(fs.existsSync(inside('authority',id+'.authority.json'))) fail('new-empty-conflicting-authority-evidence');
    }
    function publicStatus(id,record) {
        const current=catalog.read()?.entries.find(row=>row.storageKey===id),historical=record.stage==='ready' && (current?.phase!=='ready' || ['campaignId','incarnation','generation','nonce'].some(key=>current[key]!==record.binding[key]));
        return { requestId:record.requestId,storageKey:id,stage:record.stage,binding:record.binding ?? null,...(record.recreation?{ recreation:record.recreation }:{}),...(historical?{ historicalOnly:true }:record.stage==='ready'?{ authority:authority.resolve(id) }:{}),productionInitializationEnabled:enabled };
    }
    function status(id,{ requestId }) { owned(); const record=read(location(id,requestId).file); if(!record || record.storageKey!==id) fail('unknown-empty-campaign-operation'); return publicStatus(id,record); }
    async function initialize(id,{ requestId,name,freezeToken,recovery=false,recreateOf }) {
        if(!enabled) fail('new-empty-initialization-disabled');
        owned(); const files=location(id,requestId); fs.mkdirSync(files.work,{ recursive:true }); const lease=acquireCampaignOperationLease(root,id);
        try {
            let record=read(files.file);
            if(record && (record.storageKey!==id || record.name!==name || (record.recreateOf ?? null)!==(recreateOf ?? null))) fail('empty-campaign-operation-identity-conflict');
            if(record?.stage==='ready') { const result=publicStatus(id,record); if(result.historicalOnly) fail('historical-campaign-initialization'); return result; }
            if(!record) {
                if(typeof name!=='string' || !name.trim() || name.length>4000) fail('invalid-empty-campaign-name');
                assertNoLegacy(id,Boolean(recreateOf));
                const directory=inside('campaigns'),legacyKeys=fs.existsSync(directory)?fs.readdirSync(directory,{ withFileTypes:true }).filter(entry=>entry.isFile() && /^[a-zA-Z0-9_-]+\.json$/.test(entry.name)).map(entry=>entry.name.slice(0,-5)):[];
                catalog.classifyLegacyInventory(legacyKeys);
                const existing=catalog.read()?.entries.find(row=>row.storageKey===id);
                let recreation;
                if(recreateOf) recreation=createGenerationDelete({ dataRoot:root,lifetimeLease,authority,freeze }).verifyDeleted(id,{ incarnation:recreateOf });
                else if(existing) fail('new-empty-conflicting-storage-incarnation');
                record=save(files.file,{ format:'new-empty-campaign-operation-v1',storageKey:id,requestId,name,stage:'fence',incarnation:randomUUID(),rootKey:randomUUID(),generation:randomUUID(),nonce:randomUUID(),...(recreateOf?{ recreateOf,recreation }:{}) }); boundary('empty-campaign-intent');
            }
            const generationRoot=inside('live-campaigns',record.rootKey,'generations',record.generation),dbFile=path.join(generationRoot,'campaign.sqlite');
            if(record.freezeToken && freezeToken && freezeToken!==record.freezeToken) {
                const resumed=freeze.inspect(id);
                if(resumed.resumeRequired || resumed.token!==freezeToken || ![record.freezeToken,record.resumePending?.token].includes(resumed.resumedToken) || !['draining','frozen'].includes(resumed.phase)) fail('empty-campaign-freeze-fence-moved');
                const stable=()=>{
                    owned(); assertNoLegacy(id,Boolean(recreateOf));
                    const entry=catalog.read()?.entries.find(row=>row.storageKey===id);
                    if(entry?.incarnation!==record.incarnation || entry.rootKey!==record.rootKey || entry.operation!==requestId) fail('empty-campaign-catalog-conflict');
                };
                stable(); if(resumed.phase==='draining') await freeze.seal(id,{ token:freezeToken,verifyResolved:stable });
                const fence=freeze.assertFrozen(id,freezeToken);
                let before=null;
                try { if(fs.existsSync(dbFile)) before=inspectRecoveryState(dbFile); }
                catch(error) { if(record.stage!=='initialize' || error.code!=='missing-canonical-campaign') throw error; }
                if(before && (before.storage.incarnation!==record.incarnation || before.storage.generation!==record.generation || before.head.sequence!==null || before.control.some(row=>row.stage!=='sqlite' || row.first_write))) fail('empty-campaign-recovery-state-conflict');
                record=save(files.file,{ ...record,resumePending:{ token:freezeToken,freezeDigest:fence } });
                if(record.proof) {
                    const result=await proveLiveRecoveryArtifact({ backup:inside('authority','empty-campaign-operations',id,requestId,'genesis-recovery'),unavailableRoots:[root],forbiddenRoots:[process.cwd()] });
                    record=save(files.file,{ ...record,recoveryWorkspaces:[...(record.recoveryWorkspaces ?? []),result.workspace] });
                    if(canonical(result.proof)!==canonical(record.proof)) fail('empty-campaign-renewed-proof-conflict');
                }
                stable(); if(freeze.assertFrozen(id,freezeToken)!==fence || before && canonical(inspectRecoveryState(dbFile))!==canonical(before)) fail('empty-campaign-recovery-state-moved');
                record=save(files.file,{ ...record,freezeToken,freezeDigest:fence,resumePending:null,resumptions:[...(record.resumptions ?? []),{ previousToken:record.freezeToken,freezeToken,freezeDigest:fence }] });
            }
            if(record.stage==='fence') {
                assertNoLegacy(id,Boolean(recreateOf)); const current=catalog.read(),existing=current?.entries.find(row=>row.storageKey===id);
                const replacing=record.recreation && existing?.phase==='deleted';
                if(replacing && (existing.incarnation!==record.recreation.incarnation || digest(existing)!==record.recreation.entryDigest)) fail('recreation-tombstone-moved');
                if(existing && !replacing && (existing.incarnation!==record.incarnation || existing.operation!==requestId || existing.phase!=='adopting')) fail('empty-campaign-catalog-conflict');
                if(record.recreation && !existing) fail('recreation-tombstone-missing');
                if(!existing || replacing) catalog.replace(current?.version ?? 0,entries=>[...entries.filter(row=>row.storageKey!==id),{ storageKey:id,incarnation:record.incarnation,rootKey:record.rootKey,phase:'adopting',operation:requestId }]);
                let drain=freeze.inspect(id);
                if(drain.phase==='open') drain=freeze.prepare(id);
                if(drain.resumeRequired) fail('empty-campaign-freeze-resume-required');
                if(drain.phase==='draining') await freeze.seal(id,{ token:drain.token,verifyResolved:()=>assertNoLegacy(id,Boolean(recreateOf)) });
                record=save(files.file,{ ...record,stage:'initialize',freezeToken:drain.token,freezeDigest:freeze.assertFrozen(id,drain.token) }); boundary('empty-campaign-fenced');
            }
            if(record.stage==='release-freeze' && freeze.inspect(id).phase==='open' && freeze.inspect(id).releasedToken===record.freezeToken) {
                if(authority.resolve(id).gate!=='ready') fail('empty-campaign-release-conflict');
                record=save(files.file,{ ...record,stage:'ready' }); return publicStatus(id,record);
            }
            const assertCurrent=()=>{
                owned(); assertNoLegacy(id,Boolean(recreateOf));
                if(freeze.assertFrozen(id,record.freezeToken)!==record.freezeDigest) fail('empty-campaign-freeze-fence-moved');
                const entry=catalog.read()?.entries.find(row=>row.storageKey===id);
                if(!entry || entry.incarnation!==record.incarnation || entry.rootKey!==record.rootKey || entry.operation!==requestId || !['adopting','ready'].includes(entry.phase) || entry.generation && entry.generation!==record.generation) fail('empty-campaign-catalog-conflict');
            };
            const advance=stage=>{ record=save(files.file,{ ...record,stage }); boundary('empty-campaign-'+stage); };
            assertCurrent();
            if(record.stage==='initialize') {
                fs.mkdirSync(generationRoot,{ recursive:true });
                const initializeSql=()=>initializeEmptyCanonical({ file:dbFile,incarnation:record.incarnation,generation:record.generation,nonce:record.nonce,requestId,displayName:name,assertEmpty:assertCurrent,boundary });
                let result;
                try { result=initializeSql(); }
                catch(error) {
                    if(error.code!=='empty-genesis-initialization-not-committed') throw error;
                    if(!recovery) fail('empty-genesis-explicit-resume-required');
                    assertCurrent();
                    if(fs.readdirSync(generationRoot).some(name=>!['campaign.sqlite','campaign.sqlite-wal','campaign.sqlite-shm'].includes(name) || fs.lstatSync(path.join(generationRoot,name)).isSymbolicLink())) fail('uninitialized-genesis-unexplained-members');
                    const quarantine=inside('live-campaigns',record.rootKey,'generations',record.generation+'-uninitialized-'+randomUUID());
                    fs.renameSync(generationRoot,quarantine);
                    record=save(files.file,{ ...record,uninitializedGenerations:[...(record.uninitializedGenerations ?? []),path.basename(quarantine)] });
                    fs.mkdirSync(generationRoot); result=initializeSql();
                }
                boundary('empty-campaign-sql-returned');
                const binding=Object.fromEntries(['campaignId','adoptionDigest','incarnation','generation','nonce'].map(key=>[key,result.binding[key]]));
                record=save(files.file,{ ...record,binding,manifest:result.manifest }); advance('publish');
            }
            if(record.stage==='publish') {
                const writeOnce=(file,body)=>{
                    const bytes=Buffer.from(canonical(body)); fs.mkdirSync(path.dirname(file),{ recursive:true });
                    if(fs.existsSync(file)) { if(!fs.readFileSync(file).equals(bytes)) fail('empty-campaign-publication-conflict'); }
                    else publishDurable(file,bytes);
                };
                writeOnce(inside('live-campaigns',record.rootKey,'campaign.json'),{ format:'live-campaign-v1',...record.binding });
                writeOnce(path.join(generationRoot,'evidence','genesis.json'),record.manifest);
                writeOnce(path.join(generationRoot,'legacy','remainders.json'),{ metadata:{ id,name },state:{ context:{},messages:[] },npcs:[],locations:[] });
                assertCurrent(); const current=catalog.read();
                catalog.replace(current.version,entries=>entries.map(row=>row.storageKey===id?{ ...row,...record.binding,phase:'ready' }:row));
                authority.closeCampaign(id); advance('backup');
            }
            const artifact=inside('authority','empty-campaign-operations',id,requestId,'genesis-recovery');
            if(record.stage==='backup') {
                if(!fs.existsSync(artifact)) await authority.backupGeneration(id,{ destination:artifact,freezeToken:record.freezeToken });
                const backup=verifyLiveBackup(artifact);
                if(backup.state.campaign!==record.binding.campaignId || backup.state.storage.generation!==record.generation || backup.state.control.some(row=>row.first_write) || backup.state.head.sequence!==null) fail('empty-genesis-artifact-conflict');
                advance('proof');
            }
            if(record.stage==='proof') {
                const result=await proveLiveRecoveryArtifact({ backup:artifact,unavailableRoots:[root],forbiddenRoots:[process.cwd()] }); assertCurrent();
                record=save(files.file,{ ...record,proof:result.proof,proofWorkspace:result.workspace }); advance('readiness');
            }
            if(record.stage==='readiness') {
                await withCampaignLock(id,()=>publishEmptyGenesisReadiness({ generationRoot,binding:record.binding,sourceDigest:record.manifest.digest,proof:record.proof,assertCurrent }));
                boundary('empty-campaign-readiness-returned'); advance('release-freeze');
            }
            assertCurrent(); freeze.releaseReady(id,{ token:record.freezeToken,assertReady:()=>authority.assertQuiescent(id) }); boundary('empty-campaign-freeze-released');
            record=save(files.file,{ ...record,stage:'ready' }); return publicStatus(id,record);
        } finally { lease.release(); }
    }
    function resume(id,{ requestId,freezeToken }) {
        owned(); const record=read(location(id,requestId).file);
        if(!record || record.storageKey!==id) fail('unknown-empty-campaign-operation');
        return initialize(id,{ requestId,name:record.name,freezeToken,recovery:true,recreateOf:record.recreateOf });
    }
    function recreate(id,{ requestId,name,deletedIncarnation,assetDisposition }) {
        if(typeof deletedIncarnation!=='string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(deletedIncarnation) || assetDisposition!=='preserve-shared') fail('explicit-recreation-choice-required');
        return initialize(id,{ requestId,name,recreateOf:deletedIncarnation });
    }
    return Object.freeze({ initialize,recreate,resume,status,enabled });
}
