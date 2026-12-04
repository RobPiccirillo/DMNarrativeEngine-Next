import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { assertOwnedLease } from '../../lib/dataDirectoryLease.js';
import { readStrictJson,publishDurable } from '../../lib/durablePublication.js';
import { createStorageCatalog } from '../canonicalAdoption/storageCatalog.js';
import { acquireCampaignOperationLease } from './campaignOperationLease.js';
import { inspectSchemaUpgradeSource,createSchemaUpgradeCopy,openSchemaUpgradeRecovery,rebindSchemaUpgradeCopy } from '../../repositories/live/SchemaUpgradeRepository.js';
import { collectLiveRecoveryMembers } from './recoveryMembers.js';
import { backupLiveGeneration,verifyLiveBackup } from './backup.js';
import { proveLiveRecoveryArtifact } from './isolatedProof.js';
import { publishSchemaUpgradeReadiness } from './readiness.js';
import { canonical,digest,hash,fail } from '../../repositories/live/value.js';

/** Explicit known-prefix upgrade. Original SQL and its generation are retained.
 * Only a native copy is migrated; the locator remains closed until publication. */
export function createSchemaUpgradeLifecycle({ dataRoot,lifetimeLease,authority,freeze,assetRoots={},enabled=false,boundary=()=>{} }) {
    const root=path.resolve(dataRoot),catalog=createStorageCatalog(root),fields=['campaignId','adoptionDigest','incarnation','generation','nonce'];
    const owned=()=>assertOwnedLease(lifetimeLease,root,'application-server');
    function inside(...parts) {
        let file=root;
        if(fs.lstatSync(root).isSymbolicLink()) fail('schema-upgrade-symlink');
        for(const part of parts) {
            if(typeof part!=='string' || !/^[a-zA-Z0-9_.-]+$/.test(part) || part==='.' || part==='..') fail('unsafe-schema-upgrade-path');
            file=path.join(file,part); if(fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) fail('schema-upgrade-symlink');
        }
        return file;
    }
    function locate(id,requestId) {
        if(typeof id!=='string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(id) || typeof requestId!=='string' || !/^[a-f0-9-]{36}$/.test(requestId)) fail('invalid-schema-upgrade-operation');
        const work=inside('authority','schema-upgrade-operations',id,requestId); return { work,file:path.join(work,'operation.json') };
    }
    function read(file) {
        if(fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) fail('schema-upgrade-symlink');
        const value=readStrictJson(file); if(!value) return null;
        const { digest:checksum,...body }=value;
        if(body.format!=='schema-upgrade-operation-v1' || digest(body)!==checksum) fail('schema-upgrade-operation-recovery-required'); return body;
    }
    const save=(file,body)=>{ fs.mkdirSync(path.dirname(file),{ recursive:true }); publishDurable(file,Buffer.from(canonical({ ...body,digest:digest(body) }))); return body; };
    function source(id,storage) {
        const entry=catalog.inspect(id);
        if(!storage || fields.some(key=>storage[key]!==entry.binding[key]) || entry.portable.nonce!==storage.nonce) fail('schema-upgrade-currentness-conflict');
        if(entry.binding.phase!=='ready') fail('schema-upgrade-requires-ready-generation');
        const inventory=inspectSchemaUpgradeSource({ file:entry.dbFile,binding:storage });
        if(inventory.version>=22) fail('schema-upgrade-not-required');
        if(inventory.storage.gate!=='ready' || inventory.unresolved.some(Boolean)) fail('schema-upgrade-operational-recovery-required');
        return { entry,inventory };
    }
    function prepare(id,{ storage }) {
        if(!enabled) fail('schema-upgrade-disabled'); owned();
        const lease=acquireCampaignOperationLease(root,id);
        try { source(id,storage); const current=freeze.inspect(id); return current.phase==='open'?freeze.prepare(id):current; }
        finally { lease.release(); }
    }
    function inventory(directory) {
        const rows=[];
        function walk(current,prefix='') {
            for(const name of fs.readdirSync(current).sort()) {
                if(!/^[a-zA-Z0-9_.-]+$/.test(name) || name==='.' || name==='..') fail('unsafe-schema-upgrade-member');
                if(!prefix && ['campaign.sqlite','campaign.sqlite-wal','campaign.sqlite-shm'].includes(name)) continue;
                const file=path.join(current,name),relative=prefix+name,stat=fs.lstatSync(file);
                if(stat.isSymbolicLink()) fail('schema-upgrade-symlink');
                if(stat.isDirectory()) walk(file,relative+'/');
                else if(stat.isFile()) { const bytes=fs.readFileSync(file); rows.push({ path:relative,hash:hash(bytes),bytes:bytes.length }); }
                else fail('unsafe-schema-upgrade-member');
            }
        }
        walk(directory); return rows;
    }
    function copyMembers(record,target,assertCurrent) {
        for(const member of record.members) {
            const from=path.join(record.oldRoot,...member.path.split('/')),to=path.join(target,...member.path.split('/')),bytes=fs.readFileSync(from);
            assertCurrent(); if(hash(bytes)!==member.hash || bytes.length!==member.bytes) fail('schema-upgrade-generation-moved');
            if(fs.existsSync(to)) { if(fs.lstatSync(to).isSymbolicLink() || !fs.readFileSync(to).equals(bytes)) fail('schema-upgrade-member-conflict'); }
            else { fs.mkdirSync(path.dirname(to),{ recursive:true }); publishDurable(to,bytes); }
        }
    }
    function publicStatus(record) { return { requestId:record.requestId,storageKey:record.storageKey,stage:record.stage,storage:record.binding,nextStorage:record.nextBinding,fromVersion:record.inventory.version,toVersion:22,freezeToken:record.resumePending?.token ?? record.freezeToken }; }
    function status(id,{ requestId }) { owned(); const record=read(locate(id,requestId).file); if(!record) fail('unknown-schema-upgrade-operation'); return publicStatus(record); }
    async function upgrade(id,{ requestId,storage,freezeToken }) {
        if(!enabled) fail('schema-upgrade-disabled'); owned(); const files=locate(id,requestId),lease=acquireCampaignOperationLease(root,id);
        try {
            let record=read(files.file);
            if(record && (record.storageKey!==id || canonical(storage)!==canonical(record.binding))) fail('schema-upgrade-operation-identity-conflict');
            if(record?.stage==='ready') return publicStatus(record);
            if(!record) {
                const initial=source(id,storage),stable=()=>{ owned(); if(canonical(source(id,storage).inventory)!==canonical(initial.inventory)) fail('schema-upgrade-source-moved'); };
                if(freeze.inspect(id).phase==='draining') await freeze.seal(id,{ token:freezeToken,verifyResolved:stable });
                const fence=freeze.assertFrozen(id,freezeToken),oldRoot=path.dirname(initial.entry.dbFile),nextBinding={ ...storage,generation:randomUUID(),nonce:randomUUID() };
                const evidence=fs.readFileSync(path.join(oldRoot,'evidence','readiness.json')),ready=JSON.parse(evidence),{ digest:checksum,...body }=ready;
                if(digest(body)!==checksum || canonical(ready.binding)!==canonical(storage)) fail('schema-upgrade-readiness-source-conflict');
                record=save(files.file,{ format:'schema-upgrade-operation-v1',requestId,storageKey:id,stage:'close-generation',binding:storage,nextBinding,rootKey:initial.entry.binding.rootKey,oldRoot,oldDb:initial.entry.dbFile,inventory:initial.inventory,members:inventory(oldRoot),sourceDigest:ready.sourceDigest,previousEvidence:evidence.toString('base64'),freezeToken,freezeDigest:fence,copyAttempt:randomUUID() }); boundary('schema-upgrade-intent');
            }
            const newRoot=inside('live-campaigns',record.rootKey,'generations',record.nextBinding.generation),newDb=path.join(newRoot,'campaign.sqlite');
            const stable=()=>{
                owned();
                const entry=catalog.read()?.entries.find(row=>row.storageKey===id);
                const scope=value=>Object.fromEntries(fields.map(key=>[key,value?.[key]]));
                if(!entry || entry.rootKey!==record.rootKey || !['ready','upgrading'].includes(entry.phase) || ![canonical(record.binding),canonical(record.nextBinding)].includes(canonical(scope(entry)))) fail('schema-upgrade-catalog-moved');
                const portable=readStrictJson(inside('live-campaigns',record.rootKey,'campaign.json'));
                if(portable?.format!=='live-campaign-v1' || ![canonical(record.binding),canonical(record.nextBinding)].includes(canonical(scope(portable)))) fail('schema-upgrade-portable-moved');
                if(canonical(inspectSchemaUpgradeSource({ file:record.oldDb,binding:record.binding }))!==canonical(record.inventory) || canonical(inventory(record.oldRoot))!==canonical(record.members)) fail('schema-upgrade-source-moved');
            };
            if(record.stage==='release-freeze') {
                const released=freeze.inspect(id);
                if(released.phase==='open' && released.releasedToken===freezeToken) {
                    stable(); if(canonical(authority.resolve(id).storage)!==canonical(record.nextBinding)) fail('schema-upgrade-publication-conflict');
                    record=save(files.file,{ ...record,stage:'ready' }); return publicStatus(record);
                }
            }
            if(record.freezeToken!==freezeToken) {
                const resumed=freeze.inspect(id),previous=record.resumePending?.token ?? record.freezeToken;
                if(resumed.resumeRequired || resumed.token!==freezeToken || resumed.resumedToken!==previous || !['draining','frozen'].includes(resumed.phase)) fail('schema-upgrade-freeze-fence-moved');
                stable(); if(resumed.phase==='draining') await freeze.seal(id,{ token:freezeToken,verifyResolved:stable });
                const fence=freeze.assertFrozen(id,freezeToken); record=save(files.file,{ ...record,resumePending:{ token:freezeToken,freezeDigest:fence } }); boundary('schema-upgrade-resume-intent');
                for(const [artifact,prior] of [[record.preArtifact,record.preProof],[record.upgradeArtifact,record.upgradeProof]]) if(prior) {
                    const repeated=await proveLiveRecoveryArtifact({ backup:artifact,unavailableRoots:[root,...Object.values(assetRoots)].map(value=>path.resolve(value)),forbiddenRoots:[process.cwd()] });
                    record=save(files.file,{ ...record,recoveryWorkspaces:[...(record.recoveryWorkspaces ?? []),repeated.workspace] });
                    if(canonical(repeated.proof)!==canonical(prior)) fail('schema-upgrade-renewed-proof-conflict');
                }
                stable(); if(freeze.assertFrozen(id,freezeToken)!==fence) fail('schema-upgrade-freeze-fence-moved');
                record=save(files.file,{ ...record,freezeToken,freezeDigest:fence,resumePending:null });
            }
            const assertCurrent=()=>{ stable(); if(freeze.assertFrozen(id,freezeToken)!==record.freezeDigest) fail('schema-upgrade-freeze-fence-moved'); };
            const advance=stage=>{ record=save(files.file,{ ...record,stage }); boundary('host-schema-upgrade-'+stage); };
            assertCurrent();
            if(record.stage==='close-generation') {
                authority.closeCampaign(id); const current=catalog.read();
                catalog.replace(current.version,entries=>entries.map(row=>row.storageKey===id?{ ...row,phase:'upgrading',operation:requestId,pendingGeneration:record.nextBinding.generation }:row));
                advance('upgrade-copy');
            }
            if(record.stage==='upgrade-copy') {
                fs.mkdirSync(newRoot,{ recursive:true }); copyMembers(record,newRoot,assertCurrent);
                const attempts=path.join(files.work,'copies'); fs.mkdirSync(attempts,{ recursive:true });
                // Never overwrite a partially migrated native copy. Keep every
                // attempt; recovery takes a fresh copy from the unchanged source.
                const attempt=path.join(attempts,record.copyAttempt); fs.mkdirSync(attempt,{ recursive:true });
                if(fs.readdirSync(attempt).length || fs.existsSync(newDb)) {
                    if(fs.existsSync(newDb)) { const quarantined=path.join(attempts,'displaced-'+randomUUID()); fs.mkdirSync(quarantined); for(const suffix of ['','-wal','-shm']) if(fs.existsSync(newDb+suffix)) fs.renameSync(newDb+suffix,path.join(quarantined,'campaign.sqlite'+suffix)); }
                    record=save(files.file,{ ...record,copyAttempt:randomUUID() });
                }
                const currentAttempt=path.join(attempts,record.copyAttempt); fs.mkdirSync(currentAttempt,{ recursive:true });
                const result=await createSchemaUpgradeCopy({ sourceFile:record.oldDb,binding:record.binding,recoveryFile:path.join(currentAttempt,'source.sqlite'),destination:newDb,assertFrozen:assertCurrent,boundary });
                if(canonical(result.source)!==canonical(record.inventory)) fail('schema-upgrade-source-moved');
                const retained=path.join(newRoot,'evidence','schema-upgrade',requestId); fs.mkdirSync(retained,{ recursive:true });
                const bytes=fs.readFileSync(result.recoveryFile),target=path.join(retained,'source.sqlite');
                if(fs.existsSync(target)) { if(!fs.readFileSync(target).equals(bytes)) fail('schema-upgrade-recovery-source-conflict'); } else publishDurable(target,bytes);
                const body={ format:'schema-upgrade-source-evidence-v1',requestId,inventory:record.inventory }; publishDurable(path.join(retained,'inventory.json'),Buffer.from(canonical({ ...body,digest:digest(body) })));
                advance('pre-backup');
            }
            const backup=async(destination)=>{
                const binding=record.stage==='pre-backup'?record.binding:record.nextBinding,recovery=openSchemaUpgradeRecovery({ file:newDb,binding });
                try {
                    const remainders=readStrictJson(path.join(newRoot,'legacy','remainders.json')),entry={ ...catalog.read().entries.find(row=>row.storageKey===id),...binding,phase:'ready' },portable={ format:'live-campaign-v1',...binding };
                    const collected=()=>collectLiveRecoveryMembers({ dataRoot:root,storageKey:id,generationRoot:newRoot,portable,catalogEntry:entry,remainders,recovery,assetRoots }),members=collected(),state=recovery.state();
                    await backupLiveGeneration({ repository:recovery,destination,members:members.members,fence:{ closed:true,campaign:binding.campaignId,generation:binding.generation },assertFence:()=>{ assertCurrent(); if(canonical(recovery.state())!==canonical(state) || collected().digest!==members.digest) fail('schema-upgrade-backup-source-moved'); } });
                } finally { recovery.close(); }
            };
            if(record.stage==='pre-backup') {
                const artifact=path.join(files.work,'pre-upgrade-'+record.copyAttempt);
                if(!fs.existsSync(artifact)) { if(fs.existsSync(artifact+'.partial')) record=save(files.file,{ ...record,copyAttempt:randomUUID() }); await backup(path.join(files.work,'pre-upgrade-'+record.copyAttempt)); }
                record=save(files.file,{ ...record,preArtifact:path.join(files.work,'pre-upgrade-'+record.copyAttempt) }); advance('pre-proof');
            }
            const prove=async artifact=>{ const result=await proveLiveRecoveryArtifact({ backup:artifact,unavailableRoots:[root,...Object.values(assetRoots)].map(value=>path.resolve(value)),forbiddenRoots:[process.cwd()] }); assertCurrent(); return result; };
            if(record.stage==='pre-proof') { const result=await prove(record.preArtifact); record=save(files.file,{ ...record,preProof:result.proof,preWorkspace:result.workspace }); advance('rebind-generation'); }
            if(record.stage==='rebind-generation') {
                const result=rebindSchemaUpgradeCopy({ file:newDb,binding:record.binding,nextBinding:record.nextBinding,sourceInventory:record.inventory,preProof:record.preProof,assertCurrent }); boundary('schema-upgrade-rebind-committed');
                record=save(files.file,{ ...record,evidenceId:result.evidenceId }); advance('generation-backup');
            }
            if(record.stage==='generation-backup') {
                let artifact=record.upgradeArtifact ?? path.join(files.work,'upgraded-'+randomUUID());
                if(fs.existsSync(artifact+'.partial')) artifact=path.join(files.work,'upgraded-'+randomUUID());
                record=save(files.file,{ ...record,upgradeArtifact:artifact });
                if(!fs.existsSync(artifact)) await backup(artifact);
                if(verifyLiveBackup(artifact).state.storage.generation!==record.nextBinding.generation) fail('schema-upgrade-artifact-binding-conflict');
                if(!fs.readFileSync(path.join(artifact,'assets-manifest.json')).equals(fs.readFileSync(path.join(record.preArtifact,'assets-manifest.json')))) fail('schema-upgrade-assets-moved');
                advance('generation-proof');
            }
            if(record.stage==='generation-proof') { const result=await prove(record.upgradeArtifact); record=save(files.file,{ ...record,upgradeProof:result.proof,upgradeWorkspace:result.workspace }); advance('open-readiness'); }
            if(record.stage==='open-readiness') {
                publishSchemaUpgradeReadiness({ generationRoot:newRoot,binding:record.nextBinding,sourceDigest:record.sourceDigest,evidenceId:record.evidenceId,preProof:record.preProof,upgradeProof:record.upgradeProof,previousEvidence:Buffer.from(record.previousEvidence,'base64'),assertCurrent });
                boundary('schema-upgrade-readiness-committed'); advance('publish-generation');
            }
            if(record.stage==='publish-generation') {
                assertCurrent(); publishDurable(inside('live-campaigns',record.rootKey,'campaign.json'),Buffer.from(canonical({ format:'live-campaign-v1',...record.nextBinding })));
                const current=catalog.read(); catalog.replace(current.version,entries=>entries.map(row=>row.storageKey===id?{ ...row,...record.nextBinding,phase:'ready',pendingGeneration:null }:row));
                authority.closeCampaign(id); advance('release-freeze');
            }
            if(record.stage==='release-freeze') {
                assertCurrent(); freeze.releaseReady(id,{ token:freezeToken,assertReady:()=>authority.assertQuiescent(id) }); boundary('schema-upgrade-freeze-released'); record=save(files.file,{ ...record,stage:'ready' });
            }
            return publicStatus(record);
        } finally { lease.release(); }
    }
    return Object.freeze({ prepare,upgrade,status,enabled });
}
