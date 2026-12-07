import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { assertOwnedLease } from '../../lib/dataDirectoryLease.js';
import { readStrictJson,publishDurable,byteVersion } from '../../lib/durablePublication.js';
import { withCampaignLock } from '../../lib/writeLock.js';
import { createStorageCatalog } from '../canonicalAdoption/storageCatalog.js';
import { sealedSources } from '../canonicalAdoption/source.js';
import { adoptedLegacySourceFiles } from '../canonicalAdoption/adoptedLegacySource.js';
import { readShadowSource } from '../canonicalAdoption/shadowSource.js';
import { inspectRecoveryState } from '../../repositories/live/BackupRepository.js';
import { commitPrewriteRollback } from '../../repositories/live/RollbackRepository.js';
import { acquireCampaignOperationLease } from './campaignOperationLease.js';
import { verifyLiveBackup,stageLiveBackupRestore } from './backup.js';
import { proveLiveRecoveryArtifact } from './isolatedProof.js';
import { mergeRollbackRemainders } from './rollbackRemainders.js';
import { publishLegacyReadiness } from './readiness.js';
import { canonical,digest,hash,fail } from '../../repositories/live/value.js';

/** Prewrite rollback restores the sealed legacy owner, never SQL fiction. */
export function createGenerationRollback({ dataRoot,lifetimeLease,authority,freeze,sourceOptions={},boundary=()=>{} }) {
    const root=path.resolve(dataRoot),catalog=createStorageCatalog(root);
    const owned=()=>assertOwnedLease(lifetimeLease,root,'application-server');
    const currentSource=(id,input)=>{
        const sourceOwner=input.manifest.hostFence?.sourceOwner,options={ ...sourceOptions,dataRoot:root,campaign:id };
        return readShadowSource(sourceOwner?{ ...options,sourceOwner,sourceFiles:adoptedLegacySourceFiles({ ...options,sourceOwner }) }:options);
    };
    function inside(...parts) {
        let current=root;
        for(const part of parts) {
            if(typeof part!=='string' || !/^[a-zA-Z0-9_.-]+$/.test(part) || part==='.' || part==='..') fail('unsafe-rollback-path');
            current=path.join(current,part); if(fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) fail('rollback-operation-symlink');
        }
        return current;
    }
    function locate(id,requestId) {
        if(!/^[a-zA-Z0-9_-]{1,100}$/.test(id) || typeof requestId!=='string' || !/^[a-f0-9-]{36}$/.test(requestId)) fail('invalid-rollback-operation');
        return { work:inside('authority','rollback-operations',id,requestId),file:inside('authority','rollback-operations',id,requestId,'operation.json') };
    }
    function read(file) {
        const value=readStrictJson(file); if(!value) return null;
        const { digest:checksum,...body }=value;
        if(body.format!=='whole-core-rollback-v1' || digest(body)!==checksum) fail('rollback-operation-recovery-required'); return body;
    }
    const save=(file,body)=>{ publishDurable(file,Buffer.from(canonical({ ...body,digest:digest(body) }))); return body; };
    function snapshot(directory,manifestDigest) {
        if(fs.lstatSync(directory).isSymbolicLink()) fail('rollback-source-symlink');
        const file=path.join(directory,'manifest.json');
        if(fs.existsSync(file)) { const manifest=readStrictJson(file); if(manifest?.tool==='phase2.v1' && manifest.digest===manifestDigest) return directory; }
        for(const entry of fs.readdirSync(directory,{ withFileTypes:true })) {
            if(entry.isSymbolicLink()) fail('rollback-source-symlink');
            if(entry.isDirectory()) { const found=snapshot(path.join(directory,entry.name),manifestDigest); if(found) return found; }
        }
        return null;
    }
    function ownerFiles(id,input,remainders,control) {
        const merged=mergeRollbackRemainders(Object.fromEntries(input.documents),remainders),files=new Map();
        for(const source of input.manifest.sources) if(source.presence==='present' && source.path.startsWith('campaigns/'+id+'.') && source.family!=='acceptance') {
            const value=merged[source.family] ?? input.documents.get(source.family),original=input.documents.get(source.family);
            files.set(path.basename(source.path),source.path.endsWith('.json') && canonical(value)!==canonical(original)?Buffer.from(canonical(value)):input.raw.get(source.family));
        }
        // These are host projection metadata, retained in canonical remainders
        // and backups. The actual legacy archive already owns its exact headers.
        for(const [family,value] of Object.entries(merged)) if(!['acceptance','drafts','archive.presentation','host.compatibility'].includes(family) && !input.manifest.sources.some(source=>source.family===family && source.presence==='present')) {
            const source=input.manifest.sources.find(source=>source.family===family);
            const name=source?.path.startsWith('campaigns/'+id+'.')?path.basename(source.path):id+'.'+family+'.json';
            if(!/^[a-zA-Z0-9_.-]+\.json$/.test(name)) fail('unclassified-rollback-remainder-file'); files.set(name,Buffer.from(canonical(value)));
        }
        let drafts=merged.drafts;
        if(!drafts) drafts={ schemaVersion:1,campaignInstance:control.instance,activeSetId:null,sets:[],conflicts:[],anchor:{ head:control.head,highWater:control.high_water,sources:{ state:byteVersion(files.get(id+'.state.json') ?? null),archive:byteVersion(files.get(id+'.archive.md') ?? null),index:byteVersion(files.get(id+'.archive.index.json') ?? null) } },storageGuard:{ format:'legacy-storage-scope-v1',storageId:id,token:control.storage_token,phase:'ready',history:[] } };
        else { drafts=structuredClone(drafts); delete drafts.transitions; }
        files.set(id+'.drafts.json',Buffer.from(canonical(drafts))); return files;
    }
    async function rollback(id,{ requestId,freezeToken }) {
        owned(); const files=locate(id,requestId); fs.mkdirSync(files.work,{ recursive:true }); const lease=acquireCampaignOperationLease(root,id);
        try {
            let record=read(files.file);
            if(record?.stage==='ready') return status(id,{ requestId });
            if(record?.stage==='release-freeze' && freeze.inspect(id).phase==='open' && freeze.inspect(id).releasedToken===freezeToken) {
                const selected=authority.resolve(id); if(!selected.legacyAdapter || selected.gate!=='ready' || canonical(selected.storage)!==canonical(record.nextBinding)) fail('rollback-freeze-release-conflict');
                save(files.file,{ ...record,stage:'ready' }); return status(id,{ requestId });
            }
            if(record && record.freezeToken!==freezeToken) {
                const resumed=freeze.inspect(id),previousToken=record.resumePending?.token ?? record.freezeToken;
                if(resumed.resumeRequired || !['draining','frozen'].includes(resumed.phase) || resumed.token!==freezeToken || resumed.resumedToken!==previousToken) fail('rollback-freeze-fence-moved');
                const verifyResolved=()=>{
                    owned(); const input=sealedSources(record.source),current=currentSource(id,input);
                    if(canonical(inspectRecoveryState(record.oldDb))!==canonical(record.oldState) || input.manifest.digest!==record.sourceDigest || current.fingerprint!==digest([input.manifest.sources,input.manifest.objects])) fail('rollback-recovery-source-moved');
                    const entry=catalog.read()?.entries.find(row=>row.storageKey===id);
                    if(!entry || entry.campaignId!==record.oldBinding.campaignId || entry.incarnation!==record.oldBinding.incarnation || ![record.oldBinding.generation,record.nextBinding.generation].includes(entry.generation)) fail('rollback-catalog-moved');
                };
                verifyResolved(); if(resumed.phase==='draining') await freeze.seal(id,{ token:freezeToken,verifyResolved });
                const renewed=freeze.assertFrozen(id,freezeToken); record=save(files.file,{ ...record,resumePending:{ token:freezeToken,digest:renewed } });
                for(const [artifact,prior] of [[record.preArtifact,record.preProof],[record.legacyArtifact,record.legacyProof]]) if(prior) {
                    const result=await proveLiveRecoveryArtifact({ backup:artifact,unavailableRoots:[root,...Object.values(sourceOptions.assetRoots ?? {})].map(value=>path.resolve(value)),forbiddenRoots:[process.cwd()] });
                    record=save(files.file,{ ...record,recoveryWorkspaces:[...(record.recoveryWorkspaces ?? []),result.workspace] });
                    if(canonical(result.proof)!==canonical(prior)) fail('rollback-renewed-proof-conflict');
                }
                verifyResolved(); if(freeze.assertFrozen(id,freezeToken)!==renewed) fail('rollback-freeze-fence-moved');
                record=save(files.file,{ ...record,freezeToken,freezeDigest:renewed,resumePending:null,resumptions:[...(record.resumptions ?? []),{ previousToken:record.freezeToken,freezeToken,freezeDigest:renewed,sourceDigest:record.sourceDigest }] }); boundary('rollback-fence-renewed');
            }
            const fence=freeze.assertFrozen(id,freezeToken);
            if(!record) {
                const selected=authority.resolve(id); if(selected.firstWrite || selected.stage==='retired') fail('rollback-prohibited');
                if(selected.selection!=='sqlite' || selected.gate!=='ready') fail('rollback-requires-ready-unwritten-sql');
                if(['new-empty','canonical-copy'].includes(selected.initialization)) fail('rollback-has-no-legacy-owner');
                authority.assertQuiescent(id); const entry=catalog.inspect(id),oldRoot=path.dirname(entry.dbFile),previous=fs.readFileSync(path.join(oldRoot,'evidence/readiness.json'));
                const sourceDigest=JSON.parse(previous.toString('utf8')).sourceDigest,source=snapshot(path.join(oldRoot,'evidence'),sourceDigest);
                if(!source) fail('missing-bound-final-source-evidence');
                sealedSources(source);
                record=save(files.file,{ format:'whole-core-rollback-v1',storageKey:id,requestId,stage:'pre-backup',freezeToken,freezeDigest:fence,oldBinding:selected.storage,nextBinding:{ ...selected.storage,generation:randomUUID(),nonce:randomUUID() },rootKey:entry.binding.rootKey,oldDb:entry.dbFile,oldState:inspectRecoveryState(entry.dbFile),source,sourceDigest,previousEvidence:previous.toString('base64'),preArtifact:path.join(files.work,'sql-generation'),legacyArtifact:path.join(files.work,'legacy-generation') });
                boundary('rollback-intent-published');
            }
            if(record.freezeToken!==freezeToken || record.freezeDigest!==fence) fail('rollback-freeze-fence-moved');
            const newRoot=inside('live-campaigns',record.rootKey,'generations',record.nextBinding.generation),newDb=path.join(newRoot,'campaign.sqlite');
            const assertCurrent=()=>{
                owned(); if(freeze.assertFrozen(id,freezeToken)!==record.freezeDigest || canonical(inspectRecoveryState(record.oldDb))!==canonical(record.oldState)) fail('rollback-source-generation-moved');
                const input=sealedSources(record.source),current=currentSource(id,input);
                if(input.manifest.digest!==record.sourceDigest || current.fingerprint!==digest([input.manifest.sources,input.manifest.objects])) fail('rollback-frozen-source-moved');
                const entry=catalog.read()?.entries.find(row=>row.storageKey===id);
                if(!entry || !['ready','adopting'].includes(entry.phase) || entry.campaignId!==record.oldBinding.campaignId || entry.incarnation!==record.oldBinding.incarnation || ![record.oldBinding.generation,record.nextBinding.generation].includes(entry.generation)) fail('rollback-catalog-moved');
            };
            const advance=stage=>{ record=save(files.file,{ ...record,stage }); boundary('rollback-'+stage); };
            assertCurrent();
            if(record.stage==='pre-backup') {
                if(!fs.existsSync(record.preArtifact)) await authority.backupGeneration(id,{ destination:record.preArtifact,freezeToken });
                if(canonical(verifyLiveBackup(record.preArtifact).state)!==canonical(record.oldState)) fail('rollback-pre-artifact-conflict'); advance('pre-proof');
            }
            const proof=async artifact=>{ const result=await proveLiveRecoveryArtifact({ backup:artifact,unavailableRoots:[root,...Object.values(sourceOptions.assetRoots ?? {})].map(value=>path.resolve(value)),forbiddenRoots:[process.cwd()] }); assertCurrent(); return result; };
            if(record.stage==='pre-proof') { const result=await proof(record.preArtifact); record=save(files.file,{ ...record,preProof:result.proof,preWorkspace:result.workspace }); advance('stage-generation'); }
            if(record.stage==='stage-generation') {
                await withCampaignLock(id,()=>{
                    assertCurrent(); const current=catalog.read(); catalog.replace(current.version,entries=>entries.map(row=>row.storageKey===id?{ ...row,phase:'adopting',pendingGeneration:record.nextBinding.generation,operation:requestId }:row));
                    authority.closeCampaign(id); stageLiveBackupRestore({ backup:record.preArtifact,restoreRoot:newRoot,resume:true });
                }); advance('commit-control');
            }
            if(record.stage==='commit-control') {
                const input=sealedSources(record.source),committed=await withCampaignLock(id,()=>commitPrewriteRollback({ file:newDb,binding:record.oldBinding,nextBinding:record.nextBinding,sourceManifest:record.sourceDigest,journalBytes:input.raw.get('acceptance') ?? null,preProof:record.preProof,assertCurrent }));
                boundary('rollback-sql-committed');
                const remainders=readStrictJson(path.join(newRoot,'legacy/remainders.json')),owner=path.join(newRoot,'legacy-owner'); fs.mkdirSync(owner,{ recursive:true });
                const inherited=verifyLiveBackup(record.preArtifact);
                if(inherited.digest!==record.preProof.artifactDigest) fail('rollback-inherited-owner-artifact-conflict');
                for(const [name,bytes] of ownerFiles(id,input,remainders,committed.control)) {
                    const file=path.join(owner,name); if(fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) fail('rollback-owner-symlink'); assertCurrent();
                    const current=fs.existsSync(file)?fs.readFileSync(file):null;
                    if(current && !current.equals(bytes)) {
                        const member=inherited.members.find(row=>row.path==='legacy-owner/'+name);
                        if(!member || current.length!==member.bytes || hash(current)!==member.hash) fail('rollback-owner-publication-conflict');
                    }
                    if(!current || !current.equals(bytes)) publishDurable(file,bytes);
                }
                advance('publish-generation');
            }
            if(record.stage==='publish-generation') {
                await withCampaignLock(id,()=>{
                    assertCurrent(); publishDurable(inside('live-campaigns',record.rootKey,'campaign.json'),Buffer.from(canonical({ format:'live-campaign-v1',...record.nextBinding })));
                    const current=catalog.read(); catalog.replace(current.version,entries=>entries.map(row=>row.storageKey===id?{ ...row,...record.nextBinding,phase:'ready',pendingGeneration:null }:row)); authority.closeCampaign(id);
                }); advance('legacy-backup');
            }
            if(record.stage==='legacy-backup') {
                if(!fs.existsSync(record.legacyArtifact)) await authority.backupGeneration(id,{ destination:record.legacyArtifact,freezeToken });
                const artifact=verifyLiveBackup(record.legacyArtifact); if(!artifact.state.legacyAdapter || artifact.state.storage.generation!==record.nextBinding.generation || artifact.state.control.some(row=>row.stage!=='legacy' || row.first_write)) fail('rollback-legacy-artifact-conflict'); advance('legacy-proof');
            }
            if(record.stage==='legacy-proof') { const result=await proof(record.legacyArtifact); record=save(files.file,{ ...record,legacyProof:result.proof,legacyWorkspace:result.workspace }); advance('open-readiness'); }
            if(record.stage==='open-readiness') {
                await withCampaignLock(id,()=>publishLegacyReadiness({ generationRoot:newRoot,binding:record.nextBinding,sourceDigest:record.sourceDigest,preProof:record.preProof,legacyProof:record.legacyProof,previousEvidence:Buffer.from(record.previousEvidence,'base64'),assertCurrent }));
                boundary('rollback-sql-readiness-returned'); advance('release-freeze');
            }
            if(record.stage==='release-freeze') { authority.closeCampaign(id); freeze.releaseReady(id,{ token:freezeToken,assertReady:()=>authority.assertQuiescent(id) }); boundary('rollback-freeze-released'); save(files.file,{ ...record,stage:'ready' }); }
            return status(id,{ requestId });
        } finally { lease.release(); }
    }
    function status(id,{ requestId }) { owned(); const record=read(locate(id,requestId).file); if(!record) fail('unknown-rollback-operation'); return { format:record.format,requestId,storageKey:id,stage:record.stage,generation:record.nextBinding.generation,source:'sealed-legacy-source-with-current-noncore-remainders',firstWrite:false }; }
    return Object.freeze({ rollback,status });
}
