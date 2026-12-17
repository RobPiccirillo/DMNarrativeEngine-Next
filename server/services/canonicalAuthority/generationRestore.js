import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { assertOwnedLease } from '../../lib/dataDirectoryLease.js';
import { acquireCampaignOperationLease } from './campaignOperationLease.js';
import { readStrictJson,publishDurable } from '../../lib/durablePublication.js';
import { withCampaignLock } from '../../lib/writeLock.js';
import { createStorageCatalog } from '../canonicalAdoption/storageCatalog.js';
import { createLiveBackupCatalog } from './backupCatalog.js';
import { verifyLiveBackup,stageLiveBackupRestore } from './backup.js';
import { proveLiveRecoveryArtifact } from './isolatedProof.js';
import { inspectRecoveryState,inspectPlayableRecoveryState } from '../../repositories/live/BackupRepository.js';
import { mergeStagedRestore } from '../../repositories/live/RestoreRepository.js';
import { publishRestoredReadiness } from './readiness.js';
import { canonical,digest,fail } from '../../repositories/live/value.js';

/** Explicit same-identity restoration. The displaced generation is retained. */
export function createGenerationRestore({ dataRoot,lifetimeLease,authority,freeze,assetRoots={},boundary=()=>{} }) {
    const root=path.resolve(dataRoot),catalog=createStorageCatalog(root),backups=createLiveBackupCatalog({ dataRoot:root });
    function inside(...parts) {
        let current=root;
        for(const part of parts) {
            if(typeof part!=='string' || !/^[a-zA-Z0-9_.-]+$/.test(part) || part==='.' || part==='..') fail('unsafe-generation-restore-path');
            current=path.join(current,part); if(fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) fail('restore-operation-symlink');
        }
        return current;
    }
    const owned=()=>assertOwnedLease(lifetimeLease,root,'application-server');
    function read(file) {
        const value=readStrictJson(file); if(!value) return null;
        const { digest:checksum,...body }=value;
        if(body.format!=='whole-generation-restore-v1' || digest(body)!==checksum) fail('restore-operation-recovery-required');
        return body;
    }
    function save(file,body) { publishDurable(file,Buffer.from(canonical({ ...body,digest:digest(body) }))); return body; }
    function mergeEvidence(source,destination,assertCurrent,prefix='') {
        for(const entry of fs.readdirSync(source,{ withFileTypes:true })) {
            if(entry.isSymbolicLink() || !/^[a-zA-Z0-9_.-]+$/.test(entry.name)) fail('unsafe-restore-evidence-member');
            const from=path.join(source,entry.name),relative=prefix+entry.name;
            if(relative==='readiness.json') continue; // Retained in SQL historical provenance.
            const target=path.join(destination,entry.name);
            if(fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) fail('restore-operation-symlink');
            assertCurrent();
            if(entry.isDirectory()) { fs.mkdirSync(target,{ recursive:true }); mergeEvidence(from,target,assertCurrent,relative+'/'); }
            else if(entry.isFile()) {
                const bytes=fs.readFileSync(from);
                if(fs.existsSync(target)) { if(!fs.readFileSync(target).equals(bytes)) fail('restore-historical-evidence-conflict'); }
                else { assertCurrent(); publishDurable(target,bytes); }
            } else fail('unsafe-restore-evidence-member');
        }
    }
    function location(id,requestId) {
        if(!/^[a-zA-Z0-9_-]{1,100}$/.test(id) || typeof requestId!=='string' || !/^[a-f0-9-]{36}$/.test(requestId)) fail('invalid-restore-operation');
        const parent=inside('authority','restore-operations',id),work=inside('authority','restore-operations',id,requestId);
        return { parent,work,file:inside('authority','restore-operations',id,requestId,'operation.json') };
    }
    async function restore(id,{ requestId,timestamp,freezeToken,storage,sourceArtifact,newStorageKey }) {
        owned(); const files=location(id,requestId);
        const lease=acquireCampaignOperationLease(root,id);
        try {
            let record=read(files.file);
            if(record && (record.storageKey!==id || String(record.timestamp)!==String(timestamp))) fail('restore-operation-identity-conflict');
            if(record && storage && canonical(storage)!==canonical(record.oldBinding)) fail('restore-operation-identity-conflict');
            if(record && (record.newStorageKey ?? null)!==(newStorageKey ?? null)) fail('restore-operation-identity-conflict');
            if(record?.stage==='ready') return status(id,{ requestId });
            if(record?.newStorageKey && ['rename-locator','release-freeze'].includes(record.stage)) {
                const entry=catalog.read()?.entries.find(row=>row.storageKey===record.newStorageKey);
                if(entry?.phase==='ready' && ['campaignId','incarnation','generation','nonce'].every(key=>entry[key]===record.nextBinding[key])) {
                    authority.closeCampaign(id);
                    const released=freeze.inspect(id);
                    if(released.phase==='draining' && !released.resumeRequired) await freeze.seal(id,{ token:freezeToken,verifyResolved:()=>{ if(canonical(authority.resolve(record.newStorageKey).storage)!==canonical(record.nextBinding)) fail('rename-publication-conflict'); } });
                    if(released.phase!=='open' && !released.resumeRequired) freeze.releaseReady(id,{ token:freezeToken,assertReady:()=>{ if(canonical(authority.resolve(record.newStorageKey).storage)!==canonical(record.nextBinding)) fail('rename-publication-conflict'); } });
                    save(files.file,{ ...record,stage:'ready' }); return status(id,{ requestId });
                }
            }
            if(record?.stage==='release-freeze') {
                const released=freeze.inspect(id);
                if(released.phase==='open' && released.releasedToken===freezeToken) {
                    const selected=authority.resolve(id);
                    if(selected.gate!=='ready' || canonical(selected.storage)!==canonical(record.nextBinding)) fail('restore-freeze-release-conflict');
                    save(files.file,{ ...record,stage:'ready' }); return status(id,{ requestId });
                }
            }
            if(record && record.freezeToken!==freezeToken) {
                const resumed=freeze.inspect(id),previousToken=record.resumePending?.token ?? record.freezeToken;
                if(resumed.resumeRequired || !['draining','frozen'].includes(resumed.phase) || resumed.token!==freezeToken || resumed.resumedToken!==previousToken) fail('restore-freeze-fence-moved');
                const verifyResolved=()=>{
                    owned();
                    if(canonical(inspectRecoveryState(record.oldDb))!==canonical(record.oldState) || verifyLiveBackup(record.source).digest!==record.parentBackupDigest) fail('restore-recovery-source-moved');
                    const entry=catalog.read()?.entries.find(row=>row.storageKey===id);
                    if(!entry || entry.campaignId!==record.oldBinding.campaignId || entry.incarnation!==record.oldBinding.incarnation || ![record.oldBinding.generation,record.nextBinding.generation].includes(entry.generation)) fail('restore-catalog-moved');
                };
                verifyResolved();
                if(resumed.phase==='draining') await freeze.seal(id,{ token:freezeToken,verifyResolved });
                const renewed=freeze.assertFrozen(id,freezeToken);
                record=save(files.file,{ ...record,resumePending:{ token:freezeToken,digest:renewed } });
                for(const [artifact,prior] of [[record.preArtifact,record.preProof],[record.restoreArtifact,record.restoreProof]]) if(prior) {
                    const result=await proveLiveRecoveryArtifact({ backup:artifact,unavailableRoots:[root,...Object.values(assetRoots)].map(value=>path.resolve(value)),forbiddenRoots:[process.cwd()] });
                    record=save(files.file,{ ...record,recoveryWorkspaces:[...(record.recoveryWorkspaces ?? []),result.workspace] });
                    if(canonical(result.proof)!==canonical(prior)) fail('restore-renewed-proof-conflict');
                }
                verifyResolved(); if(freeze.assertFrozen(id,freezeToken)!==renewed) fail('restore-freeze-fence-moved');
                record=save(files.file,{ ...record,freezeToken,freezeDigest:renewed,resumePending:null,resumptions:[...(record.resumptions ?? []),{ previousToken:record.freezeToken,freezeToken,freezeDigest:renewed,displacedSemanticDigest:record.oldState.semanticDigest,parentBackupDigest:record.parentBackupDigest }] });
                boundary('restore-fence-renewed');
            }
            const fence=freeze.assertFrozen(id,freezeToken);
            if(!record) {
                authority.assertQuiescent(id); const selected=authority.resolve(id),entry=catalog.inspect(id);
                if(storage && canonical(storage)!==canonical(selected.storage)) fail('restore-storage-currentness-conflict');
                if(selected.selection!=='sqlite' && !selected.legacyAdapter || selected.gate!=='ready') fail('restore-requires-ready-sql-owner');
                if(newStorageKey && (!/^[a-zA-Z0-9_-]{1,100}$/.test(newStorageKey) || newStorageKey===id || catalog.read()?.entries.some(row=>row.storageKey===newStorageKey) || fs.existsSync(path.join(root,'campaigns',newStorageKey+'.json')))) fail('storage-rename-target-conflict');
                if(newStorageKey && selected.legacyAdapter) fail('storage-rename-requires-canonical-owner');
                const source=sourceArtifact?{ directory:sourceArtifact,manifest:verifyLiveBackup(sourceArtifact) }:backups.restoreSource(entry.binding,timestamp),target=source.manifest;
                if(newStorageKey && canonical(target.state)!==canonical(inspectRecoveryState(entry.dbFile))) fail('rename-snapshot-not-current');
                const legacyTarget=target.state.legacyAdapter && target.state.control.every(row=>row.stage==='legacy' && !row.first_write);
                if(target.state.storage.gate!=='ready' || !legacyTarget && target.state.control.some(row=>!['sqlite','retired'].includes(row.stage))) fail('restore-requires-ready-sql-backup');
                if(legacyTarget && selected.firstWrite) fail('restore-legacy-after-new-owner-write-prohibited');
                if(canonical(inspectPlayableRecoveryState(path.join(source.directory,'campaign.sqlite')))!==canonical(target.state)) fail('restore-source-semantic-conflict');
                const previousEvidence=fs.readFileSync(path.join(source.directory,'evidence','readiness.json')),readiness=JSON.parse(previousEvidence.toString('utf8'));
                const { digest:checksum,...body }=readiness;
                if(digest(body)!==checksum || readiness.binding.campaignId!==entry.binding.campaignId || readiness.binding.generation!==target.state.storage.generation) fail('restore-source-readiness-conflict');
                const oldBinding=selected.storage,nextBinding={ ...oldBinding,generation:randomUUID(),nonce:randomUUID() };
                fs.mkdirSync(files.work,{ recursive:true });
                record=save(files.file,{ format:'whole-generation-restore-v1',storageKey:id,requestId,timestamp:String(timestamp),stage:'pre-backup',freezeToken,freezeDigest:fence,
                    oldBinding,nextBinding,newStorageKey:newStorageKey ?? null,rootKey:entry.binding.rootKey,oldDb:entry.dbFile,oldState:inspectRecoveryState(entry.dbFile),source:source.directory,parentBackupDigest:target.digest,
                    expectedFirstWrite:Number(Boolean(selected.firstWrite || target.state.control[0].first_write)),sourceDigest:readiness.sourceDigest,previousEvidence:previousEvidence.toString('base64'),preArtifact:path.join(files.work,'displaced-generation'),restoreArtifact:path.join(files.work,'restored-generation') });
                boundary('restore-intent-published');
            }
            if(record.freezeToken!==freezeToken || record.freezeDigest!==fence) fail('restore-freeze-fence-moved');
            const newRoot=inside('live-campaigns',record.rootKey,'generations',record.nextBinding.generation),newDb=path.join(newRoot,'campaign.sqlite');
            const assertCurrent=()=>{
                owned(); if(freeze.assertFrozen(id,freezeToken)!==record.freezeDigest) fail('restore-freeze-fence-moved');
                const entry=catalog.read()?.entries.find(row=>row.storageKey===id);
                if(!entry || entry.campaignId!==record.oldBinding.campaignId || entry.incarnation!==record.oldBinding.incarnation || entry.adoptionDigest!==record.oldBinding.adoptionDigest || !['ready','restoring'].includes(entry.phase) || ![record.oldBinding.generation,record.nextBinding.generation].includes(entry.generation)) fail('restore-catalog-moved');
                if(canonical(inspectRecoveryState(record.oldDb))!==canonical(record.oldState)) fail('restore-displaced-generation-moved');
            };
            const advance=stage=>{ record=save(files.file,{ ...record,stage }); boundary('restore-'+stage); };
            assertCurrent();
            if(record.stage==='pre-backup') {
                if(!fs.existsSync(record.preArtifact)) await authority.backupGeneration(id,{ destination:record.preArtifact,freezeToken });
                if(canonical(verifyLiveBackup(record.preArtifact).state)!==canonical(record.oldState)) fail('restore-displaced-artifact-conflict');
                advance('pre-proof');
            }
            const proof=async(artifact)=>{ const result=await proveLiveRecoveryArtifact({ backup:artifact,unavailableRoots:[root,...Object.values(assetRoots)].map(value=>path.resolve(value)),forbiddenRoots:[process.cwd()] }); assertCurrent(); return result; };
            if(record.stage==='pre-proof') {
                const result=await proof(record.preArtifact); record=save(files.file,{ ...record,preProof:result.proof,preWorkspace:result.workspace }); advance('stage-generation');
            }
            if(record.stage==='stage-generation') {
                await withCampaignLock(id,()=>{
                    assertCurrent(); const current=catalog.read();
                    catalog.replace(current.version,entries=>entries.map(row=>row.storageKey===id?{ ...row,phase:'restoring',pendingGeneration:record.nextBinding.generation,operation:requestId }:row));
                    authority.closeCampaign(id);
                    if(verifyLiveBackup(record.source).digest!==record.parentBackupDigest) fail('restore-source-artifact-moved');
                    stageLiveBackupRestore({ backup:record.source,restoreRoot:newRoot,resume:true });
                }); advance('merge-control');
            }
            if(record.stage==='merge-control') {
                mergeEvidence(path.join(record.preArtifact,'evidence'),path.join(newRoot,'evidence'),assertCurrent);
                const origin=inside('live-campaigns',record.rootKey,'generations',record.nextBinding.generation,'evidence','asset-source-'+record.parentBackupDigest); fs.mkdirSync(origin,{ recursive:true });
                for(const name of ['manifest.json','assets-manifest.json','catalog.json']) {
                    const file=path.join(origin,name),bytes=fs.readFileSync(path.join(record.source,name)); assertCurrent();
                    if(fs.existsSync(file)) { if(!fs.readFileSync(file).equals(bytes)) fail('restore-asset-origin-conflict'); }
                    else publishDurable(file,bytes);
                }
                await withCampaignLock(id,()=>mergeStagedRestore({ file:newDb,displacedFile:record.oldDb,binding:record.oldBinding,nextBinding:record.nextBinding,parentBackupDigest:record.parentBackupDigest,assertCurrent,lifecycleOperation:record }));
                boundary('restore-sql-committed'); advance('publish-generation');
            }
            if(record.stage==='publish-generation') {
                await withCampaignLock(id,()=>{
                    assertCurrent(); publishDurable(inside('live-campaigns',record.rootKey,'campaign.json'),Buffer.from(canonical({ format:'live-campaign-v1',...record.nextBinding })));
                    const current=catalog.read(); catalog.replace(current.version,entries=>entries.map(row=>row.storageKey===id?{ ...row,...record.nextBinding,phase:'ready',pendingGeneration:null }:row));
                    authority.closeCampaign(id);
                }); advance('generation-backup');
            }
            if(record.stage==='generation-backup') {
                if(!fs.existsSync(record.restoreArtifact)) await authority.backupGeneration(id,{ destination:record.restoreArtifact,freezeToken });
                const artifact=verifyLiveBackup(record.restoreArtifact);
                if(artifact.state.storage.generation!==record.nextBinding.generation || artifact.state.storage.gate!=='recovery' || artifact.state.control.some(row=>row.first_write!==record.expectedFirstWrite)) fail('restore-artifact-binding-conflict');
                advance('generation-proof');
            }
            if(record.stage==='generation-proof') {
                const result=await proof(record.restoreArtifact); record=save(files.file,{ ...record,restoreProof:result.proof,restoreWorkspace:result.workspace }); advance('open-readiness');
            }
            if(record.stage==='open-readiness') {
                await withCampaignLock(id,()=>publishRestoredReadiness({ generationRoot:newRoot,binding:record.nextBinding,sourceDigest:record.sourceDigest,parentBackupDigest:record.parentBackupDigest,preProof:record.preProof,restoreProof:record.restoreProof,previousEvidence:Buffer.from(record.previousEvidence,'base64'),assertCurrent }));
                boundary('restore-sql-readiness-returned'); advance(record.newStorageKey?'rename-locator':'release-freeze');
            }
            if(record.stage==='rename-locator') {
                assertCurrent(); authority.closeCampaign(id);
                const document=catalog.read(),old=document.entries.find(row=>row.storageKey===id);
                catalog.replace(document.version,entries=>[
                    ...entries.map(row=>row.storageKey===id?{ ...row,phase:'deleted',relocatedTo:record.newStorageKey,relocationRequest:requestId }:row),
                    { ...old,storageKey:record.newStorageKey,legacyStorageKey:old.legacyStorageKey ?? id,phase:'ready',previousStorageKey:id,operationStorageKey:id,operation:requestId },
                ]);
                boundary('rename-locator-published'); record=save(files.file,{ ...record,stage:'release-freeze' });
            }
            if(record.stage==='release-freeze') {
                authority.closeCampaign(id);
                freeze.releaseReady(id,{ token:freezeToken,assertReady:()=>authority.assertQuiescent(record.newStorageKey ?? id) });
                boundary('restore-freeze-released'); record=save(files.file,{ ...record,stage:'ready' });
            }
            return status(id,{ requestId });
        } finally { lease.release(); }
    }
    function status(id,{ requestId }) { owned(); const record=read(location(id,requestId).file); if(!record) fail('unknown-restore-operation'); return { format:record.format,requestId,storageKey:id,...(record.newStorageKey?{ newStorageKey:record.newStorageKey }:{}),timestamp:record.timestamp,stage:record.stage,storage:record.oldBinding,nextStorage:record.nextBinding,freezeToken:record.resumePending?.token ?? record.freezeToken,oldGeneration:record.oldBinding.generation,generation:record.nextBinding.generation,firstWrite:Boolean(record.expectedFirstWrite) }; }
    async function rename(id,{ requestId,freezeToken,storage,newStorageKey }) {
        owned(); const files=location(id,requestId),record=read(files.file);
        if(record) return restore(id,{ requestId,freezeToken,storage,timestamp:'storage-rename',newStorageKey });
        if(!/^[a-zA-Z0-9_-]{1,100}$/.test(newStorageKey ?? '') || id===newStorageKey) fail('storage-rename-target-conflict');
        if(freeze.inspect(id).phase==='draining') await freeze.seal(id,{ token:freezeToken,verifyResolved:()=>authority.assertQuiescent(id) });
        freeze.assertFrozen(id,freezeToken);
        fs.mkdirSync(files.work,{ recursive:true }); const artifact=path.join(files.work,'rename-source');
        if(!fs.existsSync(artifact)) await authority.backupGeneration(id,{ destination:artifact,freezeToken });
        return restore(id,{ requestId,freezeToken,storage,timestamp:'storage-rename',newStorageKey,sourceArtifact:artifact });
    }
    return Object.freeze({ restore,status,rename });
}
