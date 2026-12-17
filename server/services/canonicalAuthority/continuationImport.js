import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { assertOwnedLease } from '../../lib/dataDirectoryLease.js';
import { readStrictJson,publishDurable } from '../../lib/durablePublication.js';
import { createStorageCatalog } from '../canonicalAdoption/storageCatalog.js';
import { acquireCampaignOperationLease } from './campaignOperationLease.js';
import { verifyLiveBackup,stageLiveBackupRestore,backupLiveGeneration,assertSeparateRecoveryRoots } from './backup.js';
import { proveLiveRecoveryArtifact } from './isolatedProof.js';
import { collectLiveRecoveryMembers } from './recoveryMembers.js';
import { openAuthorityRepository } from '../../repositories/live/AuthorityRouterRepository.js';
import { inspectPlayableRecoveryState } from '../../repositories/live/BackupRepository.js';
import { mergeStagedRestore } from '../../repositories/live/RestoreRepository.js';
import { publishRestoredReadiness,publishCopyReadiness } from './readiness.js';
import { createCanonicalCampaignCopy,inspectCanonicalCopy,rebindCopyReferences } from '../../repositories/live/CampaignCopyRepository.js';
import { canonical,digest,fail } from '../../repositories/live/value.js';

export function createContinuationImport({ dataRoot,lifetimeLease,authority,enabled=false,boundary=()=>{} }) {
    const root=path.resolve(dataRoot),catalog=createStorageCatalog(root),fields=['campaignId','adoptionDigest','incarnation','generation','nonce'];
    const owned=()=>assertOwnedLease(lifetimeLease,root,'application-server');
    const scope=value=>Object.fromEntries(fields.map(key=>[key,value[key]]));
    function location(id,requestId) {
        if(!/^[a-zA-Z0-9_-]{1,100}$/.test(id) || typeof requestId!=='string' || !/^[a-f0-9-]{36}$/.test(requestId)) fail('invalid-continuation-request');
        const work=path.join(root,'authority','continuation-operations',id,requestId);
        for(let current=work;current!==root;current=path.dirname(current)) if(fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) fail('continuation-symlink');
        return { work,file:path.join(work,'operation.json') };
    }
    function read(file) {
        const value=readStrictJson(file); if(!value) return null;
        const { digest:checksum,...body }=value;
        if(body.format!=='canonical-continuation-v1' || digest(body)!==checksum) fail('continuation-operation-recovery-required'); return body;
    }
    const save=(file,body)=>{ fs.mkdirSync(path.dirname(file),{ recursive:true }); publishDurable(file,Buffer.from(canonical({ ...body,digest:digest(body) }))); return body; };
    function publicStatus(record) { return { format:record.format,requestId:record.requestId,storageKey:record.storageKey,stage:record.stage,storage:record.nextBinding,sourceDigest:record.artifactDigest }; }
    function status(id,{ requestId }) { owned(); const record=read(location(id,requestId).file); if(!record) fail('unknown-continuation-operation'); return publicStatus(record); }
    async function importContinuation(id,{ requestId,backup },mode='continuation') {
        if(!enabled) fail('continuation-import-disabled'); owned();
        if(typeof backup!=='string' || !path.isAbsolute(backup)) fail('absolute-continuation-artifact-required');
        const files=location(id,requestId),lease=acquireCampaignOperationLease(root,id);
        try {
            let record=read(files.file);
            if(record && (record.storageKey!==id || record.backup!==path.resolve(backup) || (record.mode ?? 'continuation')!==mode)) fail('continuation-operation-identity-conflict');
            if(record?.stage==='ready') return publicStatus(record);
            const manifest=verifyLiveBackup(backup),sourceCatalog=readStrictJson(path.join(backup,'catalog.json'));
            if(mode==='continuation' && sourceCatalog?.entry.storageKey!==id) fail('continuation-requires-source-locator');
            if(!record) {
                assertSeparateRecoveryRoots(backup,path.join(root,'live-campaigns'));
                if(catalog.read()?.entries.some(row=>row.storageKey===id || mode==='continuation' && row.phase!=='deleted' && row.campaignId===manifest.state.campaign) || fs.existsSync(path.join(root,'campaigns',id+'.json')) || fs.existsSync(path.join(root,'authority',id+'.authority.json'))) fail('conflicting-active-continuation');
                if(canonical(inspectPlayableRecoveryState(path.join(backup,'campaign.sqlite')))!==canonical(manifest.state)) fail('continuation-source-state-conflict');
                const previousEvidence=fs.readFileSync(path.join(backup,'evidence','readiness.json')),evidence=JSON.parse(previousEvidence),{ digest:checksum,...body }=evidence;
                if(digest(body)!==checksum || canonical(scope(evidence.binding))!==canonical(scope(sourceCatalog.entry))) fail('continuation-source-readiness-conflict');
                const binding=scope(sourceCatalog.entry),nextBinding={ ...binding,...(mode==='copy'?{ incarnation:randomUUID() }:{}),generation:randomUUID(),nonce:randomUUID() };
                record=save(files.file,{ format:'canonical-continuation-v1',mode,storageKey:id,sourceStorageKey:sourceCatalog.entry.storageKey,requestId,backup:path.resolve(backup),artifactDigest:manifest.digest,binding,nextBinding,rootKey:randomUUID(),stage:'source-proof',sourceDigest:evidence.sourceDigest,previousEvidence:previousEvidence.toString('base64') }); boundary('continuation-intent');
            }
            const generationRoot=path.join(root,'live-campaigns',record.rootKey,'generations',record.nextBinding.generation),file=path.join(generationRoot,'campaign.sqlite');
            const current=()=>{
                owned(); if(verifyLiveBackup(record.backup).digest!==record.artifactDigest) fail('continuation-source-moved');
                const entries=catalog.read()?.entries ?? [],entry=entries.find(row=>row.storageKey===id);
                if(mode==='continuation' && entries.some(row=>row.storageKey!==id && row.phase!=='deleted' && row.campaignId===record.binding.campaignId) || entry && (entry.rootKey!==record.rootKey || entry.campaignId!==record.nextBinding.campaignId || !['restoring','ready'].includes(entry.phase))) fail('conflicting-active-continuation');
            };
            const advance=stage=>{ record=save(files.file,{ ...record,stage }); boundary('continuation-'+stage); };
            current();
            if(record.stage==='source-proof') {
                const result=await proveLiveRecoveryArtifact({ backup:record.backup,unavailableRoots:[root],forbiddenRoots:[process.cwd()] }); current();
                record=save(files.file,{ ...record,preProof:result.proof,preWorkspace:result.workspace }); advance('stage-generation');
            }
            if(record.stage==='stage-generation') {
                if(mode==='copy') {
                    stageLiveBackupRestore({ backup:record.backup,restoreRoot:path.join(files.work,'staged'),resume:true }); advance('copy-generation');
                } else {
                const document=catalog.read();
                if(!document?.entries.some(row=>row.storageKey===id)) catalog.replace(document?.version ?? 0,entries=>[...entries,{ storageKey:id,rootKey:record.rootKey,...record.nextBinding,phase:'restoring',operation:requestId }]);
                fs.mkdirSync(path.dirname(generationRoot),{ recursive:true });
                stageLiveBackupRestore({ backup:record.backup,restoreRoot:generationRoot,resume:true }); advance('bind-generation');
                }
            }
            if(record.stage==='copy-generation') {
                const destination=path.join(files.work,'copy.sqlite');
                if(fs.existsSync(destination)) {
                    try { inspectCanonicalCopy({ file:destination,requestId }); }
                    catch(error) {
                        if(error.code!=='missing-copy-operation') throw error;
                        fs.renameSync(destination,path.join(files.work,'uncommitted-copy-'+randomUUID()+'.sqlite'));
                    }
                }
                const copy=fs.existsSync(destination)?inspectCanonicalCopy({ file:destination,requestId }):createCanonicalCampaignCopy({ sourceFile:path.join(record.backup,'campaign.sqlite'),destination,...record.nextBinding,requestId,sourceArtifactDigest:record.artifactDigest,assertCurrent:current });
                const staged=path.join(files.work,'staged'),foreign=path.join(staged,'evidence','copy-source-'+record.artifactDigest);
                if(!fs.existsSync(foreign)) fs.cpSync(record.backup,foreign,{ recursive:true,errorOnExist:true });
                const owner=path.join(staged,'legacy-owner');
                if(fs.existsSync(owner)) fs.renameSync(owner,path.join(staged,'evidence','copy-retained-owner'));
                if(copy.genesis) publishDurable(path.join(staged,'evidence','genesis.json'),Buffer.from(canonical(copy.genesis)));
                const remainders=rebindCopyReferences(readStrictJson(path.join(record.backup,'legacy','remainders.json')),copy.manifest.idMap);
                if(remainders.metadata) remainders.metadata.id=id;
                publishDurable(path.join(staged,'legacy','remainders.json'),Buffer.from(canonical(remainders)));
                record=save(files.file,{ ...record,nextBinding:copy.binding,copyManifest:copy.manifest,copyEvidenceId:copy.evidenceId,sourceDigest:copy.genesis?.digest ?? record.sourceDigest }); advance('install-copy');
            }
            if(record.stage==='install-copy') {
                const staged=path.join(files.work,'staged'),document=catalog.read();
                if(!document?.entries.some(row=>row.storageKey===id)) catalog.replace(document?.version ?? 0,entries=>[...entries,{ storageKey:id,rootKey:record.rootKey,...record.nextBinding,phase:'restoring',operation:requestId }]);
                if(fs.existsSync(staged)) {
                    const copied=path.join(files.work,'copy.sqlite'),installed=path.join(staged,'campaign.sqlite'),original=path.join(files.work,'source-staged.sqlite');
                    if(fs.existsSync(copied)) { if(fs.existsSync(installed) && !fs.existsSync(original)) fs.renameSync(installed,original); fs.renameSync(copied,installed); }
                    const origin=path.join(staged,'evidence','asset-source-'+record.artifactDigest); fs.mkdirSync(origin,{ recursive:true });
                    for(const name of ['manifest.json','assets-manifest.json','catalog.json']) publishDurable(path.join(origin,name),fs.readFileSync(path.join(record.backup,name)));
                    fs.mkdirSync(path.dirname(generationRoot),{ recursive:true }); fs.renameSync(staged,generationRoot);
                }
                current(); advance('generation-backup');
            }
            if(record.stage==='bind-generation') {
                mergeStagedRestore({ file,displacedFile:path.join(record.backup,'campaign.sqlite'),binding:record.binding,nextBinding:record.nextBinding,parentBackupDigest:record.artifactDigest,assertCurrent:current,narratorImported:true });
                const origin=path.join(generationRoot,'evidence','asset-source-'+record.artifactDigest); fs.mkdirSync(origin,{ recursive:true });
                for(const name of ['manifest.json','assets-manifest.json']) {
                    const target=path.join(origin,name),bytes=fs.readFileSync(path.join(record.backup,name));
                    if(fs.existsSync(target)) { if(!fs.readFileSync(target).equals(bytes)) fail('continuation-asset-origin-conflict'); } else publishDurable(target,bytes);
                }
                boundary('continuation-sql-committed'); advance('generation-backup');
            }
            if(record.stage==='generation-backup') {
                const repository=openAuthorityRepository({ file,binding:record.nextBinding }),artifact=path.join(files.work,'generation');
                try {
                    const portable={ format:'live-campaign-v1',...record.nextBinding },entry={ storageKey:id,rootKey:record.rootKey,...record.nextBinding,phase:'ready' },remainders=readStrictJson(path.join(generationRoot,'legacy','remainders.json'));
                    const collect=()=>collectLiveRecoveryMembers({ dataRoot:root,storageKey:id,generationRoot,portable,catalogEntry:entry,remainders,recovery:repository.recovery });
                    const members=collect(),state=repository.recovery.state();
                    if(!fs.existsSync(artifact)) await backupLiveGeneration({ repository:repository.recovery,destination:artifact,members:members.members,fence:{ closed:true,campaign:state.campaign,generation:state.storage.generation },assertFence:()=>{ current(); if(collect().digest!==members.digest || canonical(repository.recovery.state())!==canonical(state)) fail('continuation-generation-moved'); } });
                } finally { repository.close(); }
                advance('generation-proof');
            }
            if(record.stage==='generation-proof') {
                const result=await proveLiveRecoveryArtifact({ backup:path.join(files.work,'generation'),unavailableRoots:[root],forbiddenRoots:[process.cwd()] }); current();
                record=save(files.file,{ ...record,restoreProof:result.proof,restoreWorkspace:result.workspace }); advance('readiness');
            }
            if(record.stage==='readiness') {
                if(mode==='copy') publishCopyReadiness({ generationRoot,binding:record.nextBinding,sourceDigest:record.sourceDigest,evidenceId:record.copyEvidenceId,preProof:record.preProof,copyProof:record.restoreProof,assertCurrent:current });
                else publishRestoredReadiness({ generationRoot,binding:record.nextBinding,sourceDigest:record.sourceDigest,parentBackupDigest:record.artifactDigest,preProof:record.preProof,restoreProof:record.restoreProof,previousEvidence:Buffer.from(record.previousEvidence,'base64'),assertCurrent:current });
                advance('publish-generation');
            }
            if(record.stage==='publish-generation') {
                current(); publishDurable(path.join(root,'live-campaigns',record.rootKey,'campaign.json'),Buffer.from(canonical({ format:'live-campaign-v1',...record.nextBinding })));
                const document=catalog.read(); catalog.replace(document.version,entries=>entries.map(row=>row.storageKey===id?{ ...row,phase:'ready' }:row));
                authority.closeCampaign(id); authority.assertQuiescent(id); boundary('continuation-published'); advance('ready');
            }
            return publicStatus(record);
        } finally { lease.release(); }
    }
    return Object.freeze({ importContinuation,importCopy:(id,request)=>importContinuation(id,request,'copy'),status });
}
