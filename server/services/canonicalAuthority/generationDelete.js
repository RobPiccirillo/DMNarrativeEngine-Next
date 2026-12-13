import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { assertOwnedLease } from '../../lib/dataDirectoryLease.js';
import { readStrictJson,publishDurable } from '../../lib/durablePublication.js';
import { createStorageCatalog } from '../canonicalAdoption/storageCatalog.js';
import { inspectRecoveryState } from '../../repositories/live/BackupRepository.js';
import { assertLegacySourceQuiescent } from '../canonicalAdoption/legacyQuiescence.js';
import { acquireCampaignOperationLease } from './campaignOperationLease.js';
import { proveLiveRecoveryArtifact } from './isolatedProof.js';
import { verifyLiveBackup } from './backup.js';
import { canonical,digest,hash,fail } from '../../repositories/live/value.js';

/** Deletion closes the locator and quarantines complete storage. SQL control,
 * outcomes, original evidence and displaced generations are retained intact. */
export function createGenerationDelete({ dataRoot,lifetimeLease,authority,freeze,sourceOptions={},enabled=false,boundary=()=>{} }) {
    const root=path.resolve(dataRoot),catalog=createStorageCatalog(root),safe=value=>typeof value==='string' && /^[a-zA-Z0-9_-]{1,100}$/.test(value);
    const owned=()=>assertOwnedLease(lifetimeLease,root,'application-server');
    function inside(...parts) {
        let file=root;
        if(fs.lstatSync(root).isSymbolicLink()) fail('delete-root-symlink');
        for(const part of parts) {
            if(typeof part!=='string' || !/^[a-zA-Z0-9_.-]+$/.test(part) || part==='.' || part==='..') fail('unsafe-delete-path');
            file=path.join(file,part); if(fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) fail('delete-symlink');
        }
        if(!path.resolve(file).startsWith(root+path.sep)) fail('delete-path-outside-data-root');
        return file;
    }
    function locate(id,requestId) {
        if(!safe(id) || typeof requestId!=='string' || !/^[a-f0-9-]{36}$/.test(requestId)) fail('invalid-delete-operation');
        const work=inside('authority','delete-operations',id,requestId);
        return { work,file:inside('authority','delete-operations',id,requestId,'operation.json') };
    }
    function read(file) {
        const value=readStrictJson(file); if(!value) return null;
        const { digest:checksum,...body }=value;
        if(body.format!=='campaign-delete-operation-v1' || digest(body)!==checksum) fail('delete-operation-recovery-required');
        return body;
    }
    const save=(file,body)=>{ publishDurable(file,Buffer.from(canonical({ ...body,digest:digest(body) }))); return body; };
    function publicStatus(record) { return { requestId:record.requestId,storageKey:record.storageKey,storage:record.binding,incarnation:record.binding.incarnation,campaignId:record.binding.campaignId,stage:record.stage,freezeToken:record.pendingResume?.token ?? record.freezeToken,quarantine:record.quarantine,sourceFiles:record.sources.length,assets:'retained-until-owned-reference-closure',productionDeletionEnabled:enabled }; }
    function status(id,{ requestId }) { owned(); const record=read(locate(id,requestId).file); if(!record || record.storageKey!==id) fail('unknown-delete-operation'); return publicStatus(record); }
    function sources(id) {
        const directory=inside('campaigns');
        if(!fs.existsSync(directory)) return [];
        return fs.readdirSync(directory,{ withFileTypes:true }).filter(row=>row.name.startsWith(id+'.')).map(row=>{
            if(!row.isFile() || row.isSymbolicLink()) fail('unclassified-delete-source');
            const file=inside('campaigns',row.name),bytes=fs.readFileSync(file); return { name:row.name,bytes:bytes.length,hash:hash(bytes) };
        }).sort((a,b)=>a.name.localeCompare(b.name));
    }
    function inventory(directory) {
        const rows=[];
        function walk(file,relative='') {
            const stat=fs.lstatSync(file); if(stat.isSymbolicLink()) fail('delete-symlink');
            if(stat.isDirectory()) {
                if(relative) rows.push({ path:relative,type:'directory' });
                for(const name of fs.readdirSync(file).sort()) {
                    if(!/^[a-zA-Z0-9_.-]+$/.test(name) || name==='.' || name==='..') fail('unsafe-delete-member');
                    walk(path.join(file,name),relative?relative+'/'+name:name);
                }
            } else if(stat.isFile()) { const bytes=fs.readFileSync(file); rows.push({ path:relative,type:'file',bytes:bytes.length,hash:hash(bytes) }); }
            else fail('unsupported-delete-member');
        }
        walk(directory); return rows;
    }
    async function remove(id,{ requestId,freezeToken,storage }) {
        if(!enabled) fail('campaign-deletion-disabled');
        owned(); const files=locate(id,requestId); fs.mkdirSync(files.work,{ recursive:true });
        const lease=acquireCampaignOperationLease(root,id);
        try {
            let record=read(files.file);
            if(record && storage && canonical(storage)!==canonical(record.binding)) fail('delete-operation-identity-conflict');
            if(record?.stage==='deleted') return publicStatus(record);
            if(!freeze || typeof freezeToken!=='string') fail('campaign-freeze-required');
            if(!record) {
                const selected=authority.resolve(id),entry=catalog.inspect(id);
                if(!storage || canonical(storage)!==canonical(selected.storage)) fail('delete-storage-currentness-required');
                if(!selected.adopted || entry.status!=='check-sql-authority' || !['ready','candidate'].includes(selected.gate) || selected.stage==='shadow') fail('delete-requires-ready-owner-or-explicit-abort');
                const quiescent=()=>selected.selection==='sqlite' || selected.legacyAdapter?authority.assertQuiescent(id):assertLegacySourceQuiescent(inside('campaigns'),id);
                if(freeze.inspect(id).phase==='draining') await freeze.seal(id,{ token:freezeToken,verifyResolved:quiescent });
                const fence=freeze.assertFrozen(id,freezeToken); quiescent();
                record=save(files.file,{ format:'campaign-delete-operation-v1',requestId,storageKey:id,binding:selected.storage,catalogEntry:entry.binding,stage:'backup',freezeToken,freezeDigest:fence,original:inspectRecoveryState(entry.dbFile),sources:sources(id),quarantine:['quarantine','campaigns',selected.storage.incarnation,requestId].join('/'),backupKey:randomUUID() });
                boundary('delete-intent');
            }
            const originalRoot=inside('live-campaigns',record.catalogEntry.rootKey),quarantine=inside(...record.quarantine.split('/')),retainedRoot=inside(...record.quarantine.split('/'),'root');
            const physicalRoot=()=>{
                const original=fs.existsSync(originalRoot),retained=fs.existsSync(retainedRoot);
                if(original===retained) fail('delete-root-location-conflict');
                return original?originalRoot:retainedRoot;
            };
            const assertStored=()=>{
                owned(); const entry=catalog.read()?.entries.find(row=>row.storageKey===id);
                if(!entry || entry.rootKey!==record.catalogEntry.rootKey || Object.keys(record.binding).some(key=>entry[key]!==record.binding[key]) || !['ready','quarantined','deleted'].includes(entry.phase) || entry.phase!=='ready' && entry.operation!==requestId) fail('delete-catalog-conflict');
                const file=path.join(physicalRoot(),'generations',record.binding.generation,'campaign.sqlite');
                if(canonical(inspectRecoveryState(file))!==canonical(record.original)) fail('delete-authority-moved');
                if(record.rootInventory && canonical(inventory(physicalRoot()))!==canonical(record.rootInventory)) fail('delete-root-bytes-moved');
            };
            const assertSources=()=>{
                const remaining=sources(id),expected=[];
                for(const source of record.sources) {
                    const sourceFile=inside('campaigns',source.name),target=inside(...record.quarantine.split('/'),'legacy',source.name),sourceExists=fs.existsSync(sourceFile),targetExists=fs.existsSync(target);
                    if(sourceExists===targetExists) fail('delete-source-location-conflict');
                    const bytes=fs.readFileSync(sourceExists?sourceFile:target);
                    if(bytes.length!==source.bytes || hash(bytes)!==source.hash) fail('delete-source-bytes-moved');
                    if(sourceExists) expected.push(source);
                }
                if(canonical(remaining)!==canonical(expected)) fail('delete-source-inventory-moved');
            };
            if(record.stage==='release-freeze' && freeze.inspect(id).phase==='open' && freeze.inspect(id).releasedToken===freezeToken) {
                assertStored(); assertSources(); return publicStatus(save(files.file,{ ...record,stage:'deleted' }));
            }
            if(record.freezeToken!==freezeToken) {
                const state=freeze.inspect(id),pending=record.pendingResume,predecessor=pending?.token===freezeToken?pending.previousToken:pending?.token ?? record.freezeToken;
                if(state.resumeRequired || state.token!==freezeToken || state.resumedToken!==predecessor || !['draining','frozen'].includes(state.phase)) fail('delete-freeze-fence-moved');
                assertStored(); assertSources();
                if(pending?.token!==freezeToken) { record=save(files.file,{ ...record,pendingResume:{ previousToken:predecessor,token:freezeToken } }); boundary('delete-resume-intent'); }
                if(state.phase==='draining') await freeze.seal(id,{ token:freezeToken,verifyResolved:()=>{ assertStored(); assertSources(); } });
                if(record.proof) {
                    const result=await proveLiveRecoveryArtifact({ backup:record.artifact,unavailableRoots:[root,...Object.values(sourceOptions.assetRoots ?? {})].map(value=>path.resolve(value)),forbiddenRoots:[process.cwd()] });
                    record=save(files.file,{ ...record,recoveryWorkspaces:[...(record.recoveryWorkspaces ?? []),result.workspace] });
                    if(canonical(result.proof)!==canonical(record.proof)) fail('delete-renewed-proof-conflict');
                }
                assertStored(); assertSources();
                record=save(files.file,{ ...record,freezeToken,freezeDigest:freeze.assertFrozen(id,freezeToken),pendingResume:null,resumptions:[...(record.resumptions ?? []),{ previousToken:record.freezeToken,freezeToken }] });
            }
            const assertCurrent=()=>{ if(freeze.assertFrozen(id,freezeToken)!==record.freezeDigest) fail('delete-freeze-fence-moved'); assertStored(); assertSources(); };
            const advance=(stage,point)=>{ record=save(files.file,{ ...record,stage }); if(point) boundary(point); };
            assertCurrent();
            if(record.stage==='backup') {
                let artifact=inside('authority','delete-operations',id,requestId,record.backupKey);
                if(!fs.existsSync(artifact) && fs.existsSync(artifact+'.partial')) {
                    record=save(files.file,{ ...record,abandonedBackups:[...(record.abandonedBackups ?? []),record.backupKey],backupKey:randomUUID() });
                    artifact=inside('authority','delete-operations',id,requestId,record.backupKey);
                }
                if(!fs.existsSync(artifact)) await authority.backupGeneration(id,{ destination:artifact,freezeToken,deletionSources:record.sources.map(source=>({ name:source.name,bytes:fs.readFileSync(inside('campaigns',source.name)) })) });
                const manifest=verifyLiveBackup(artifact);
                if(canonical(manifest.state)!==canonical(record.original) || !manifest.members.some(member=>member.path==='evidence/deletion-owner/index.json') || record.sources.some(source=>!manifest.members.some(member=>member.path==='evidence/deletion-owner/files/'+source.name && member.hash===source.hash && member.bytes===source.bytes))) fail('delete-backup-state-conflict');
                record=save(files.file,{ ...record,artifact }); advance('proof','delete-backup');
            }
            if(record.stage==='proof') {
                const result=await proveLiveRecoveryArtifact({ backup:record.artifact,unavailableRoots:[root,...Object.values(sourceOptions.assetRoots ?? {})].map(value=>path.resolve(value)),forbiddenRoots:[process.cwd()] });
                assertCurrent(); record=save(files.file,{ ...record,proof:result.proof,proofWorkspace:result.workspace }); advance('fence-catalog','delete-proof');
            }
            if(record.stage==='fence-catalog') {
                const current=catalog.read(),entry=current.entries.find(row=>row.storageKey===id);
                if(entry.phase==='ready') catalog.replace(current.version,entries=>entries.map(row=>row.storageKey===id?{ ...row,phase:'quarantined',operation:requestId }:row));
                authority.closeCampaign(id); advance('seal-root','delete-catalog-fenced');
            }
            if(record.stage==='seal-root') {
                authority.closeCampaign(id); assertCurrent(); record=save(files.file,{ ...record,rootInventory:inventory(physicalRoot()) }); advance('move-root','delete-root-sealed');
            }
            if(record.stage==='move-root') {
                assertCurrent(); fs.mkdirSync(quarantine,{ recursive:true });
                if(fs.existsSync(originalRoot)) fs.renameSync(originalRoot,retainedRoot);
                assertCurrent(); advance('move-sources','delete-root-quarantined');
            }
            if(record.stage==='move-sources') {
                for(const source of record.sources) {
                    assertCurrent(); const file=inside('campaigns',source.name),target=inside(...record.quarantine.split('/'),'legacy',source.name);
                    fs.mkdirSync(path.dirname(target),{ recursive:true });
                    if(fs.existsSync(file)) fs.renameSync(file,target);
                    assertCurrent(); boundary('delete-source-quarantined:'+source.name);
                }
                advance('tombstone','delete-sources-quarantined');
            }
            if(record.stage==='tombstone') {
                assertCurrent(); const current=catalog.read(),entry=current.entries.find(row=>row.storageKey===id);
                if(entry.phase!=='deleted') catalog.replace(current.version,entries=>entries.map(row=>row.storageKey===id?{ ...row,phase:'deleted',quarantine:record.quarantine,deletionProof:record.proof.digest,retainedState:record.original.semanticDigest }:row));
                advance('release-freeze','delete-tombstone-published');
            }
            assertCurrent();
            freeze.releaseDeleted(id,{ token:freezeToken,incarnation:record.binding.incarnation,assertDeleted:()=>{ assertStored(); assertSources(); if(catalog.inspect(id).binding.phase!=='deleted') fail('delete-tombstone-required'); } });
            boundary('delete-freeze-released'); return publicStatus(save(files.file,{ ...record,stage:'deleted' }));
        } finally { lease.release(); }
    }
    function verifyDeleted(id,{ incarnation }) {
        owned(); const entry=catalog.inspect(id).binding;
        if(entry.phase!=='deleted' || entry.incarnation!==incarnation || !entry.operation) fail('explicit-deleted-incarnation-required');
        const record=read(locate(id,entry.operation).file);
        if(!record || record.stage!=='deleted' || record.binding.incarnation!==incarnation || record.binding.campaignId!==entry.campaignId || record.quarantine!==entry.quarantine || record.proof?.digest!==entry.deletionProof || record.original.semanticDigest!==entry.retainedState) fail('deleted-incarnation-evidence-conflict');
        if(sources(id).length) fail('deleted-source-name-conflict');
        const retainedRoot=inside(...record.quarantine.split('/'),'root');
        if(fs.existsSync(inside('live-campaigns',entry.rootKey)) || canonical(inventory(retainedRoot))!==canonical(record.rootInventory) || canonical(inspectRecoveryState(path.join(retainedRoot,'generations',entry.generation,'campaign.sqlite')))!==canonical(record.original)) fail('deleted-generation-evidence-conflict');
        for(const source of record.sources) {
            const bytes=fs.readFileSync(inside(...record.quarantine.split('/'),'legacy',source.name));
            if(bytes.length!==source.bytes || hash(bytes)!==source.hash) fail('deleted-source-evidence-conflict');
        }
        if(verifyLiveBackup(record.artifact).digest!==record.proof.artifactDigest) fail('deleted-recovery-artifact-conflict');
        return { incarnation,entryDigest:digest(entry),deletionRequestId:entry.operation,assets:'preserved-shared' };
    }
    return Object.freeze({ remove,resume:remove,status,verifyDeleted });
}
