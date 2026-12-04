import fs from 'node:fs';
import path from 'node:path';
import { createStorageCatalog } from '../canonicalAdoption/storageCatalog.js';
import { captureHostShadowSource,validateHostSourceSnapshot } from '../canonicalAdoption/hostSnapshot.js';
import { readShadowSource } from '../canonicalAdoption/shadowSource.js';
import { prepareShadowCandidate,abortShadowCandidate,beginRetainedLegacyShadow } from '../../repositories/live/ShadowLifecycleRepository.js';
import { assertOwnedLease } from '../../lib/dataDirectoryLease.js';
import { acquireCampaignOperationLease } from './campaignOperationLease.js';
import { captureFinalLiveSource,captureResumedCutoverSource,captureFrozenAdoptedLegacySource,captureFrozenLegacySource } from '../canonicalAdoption/finalCapture.js';
import { adoptedLegacySourceFiles,assertAdoptedLegacySourceQuiescent } from '../canonicalAdoption/adoptedLegacySource.js';
import { assertLegacySourceQuiescent } from '../canonicalAdoption/legacyQuiescence.js';
import { randomUUID } from 'node:crypto';
import { prepareVerifiedCutover,commitVerifiedCutover,assertResumableCutover } from '../../repositories/live/CutoverRepository.js';
import { publishWholeCoreReadiness } from './readiness.js';
import { verifyLiveBackup,stageLiveBackupRestore } from './backup.js';
import { proveLiveRecoveryArtifact } from './isolatedProof.js';
import { publishDurable,readStrictJson } from '../../lib/durablePublication.js';
import { withCampaignLock } from '../../lib/writeLock.js';
import { readRetainedReadiness } from '../../repositories/live/AuthorityEvidenceRepository.js';
import { canonical,digest,hash,fail } from '../../repositories/live/value.js';

const safe=value=>typeof value==='string' && /^[a-zA-Z0-9_-]{1,100}$/.test(value);
/** Explicit host operation: preview and publish a shadow, never a cutover. */
export function createShadowLifecycle({ dataRoot,lifetimeLease,authority,freeze,sourceOptions={},cutoverEnabled=false,boundary=()=>{} }) {
    const root=path.resolve(dataRoot),catalog=createStorageCatalog(root),directory=path.join(root,'campaigns');
    const options=(id,sourceOwner)=>{
        const value={ ...sourceOptions,dataRoot:root,campaign:id,artifactRoot:path.join(root,'canonical-snapshots') };
        return sourceOwner?{ ...value,sourceOwner,sourceFiles:adoptedLegacySourceFiles({ ...value,sourceOwner }) }:value;
    };
    const assertSourceQuiescent=(id,sourceOwner)=>sourceOwner?assertAdoptedLegacySourceQuiescent(options(id,sourceOwner)):assertLegacySourceQuiescent(directory,id);
    function owned() { assertOwnedLease(lifetimeLease,root,'application-server'); }
    function checkPath(file) {
        if(!path.resolve(file).startsWith(root+path.sep)) fail('shadow-operation-outside-data-root');
        let current=root;
        for(const part of path.relative(root,file).split(path.sep)) { current=path.join(current,part); if(fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) fail('shadow-operation-symlink'); }
        return file;
    }
    function paths(id,requestId) {
        if(!safe(id) || typeof requestId!=='string' || !/^[a-f0-9-]{36}$/.test(requestId)) fail('invalid-shadow-operation');
        const work=path.join(root,'authority','campaign-operations',id,requestId);
        for(const file of [root,path.join(root,'authority'),path.dirname(path.dirname(work)),path.dirname(work),work]) if(fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) fail('shadow-operation-symlink');
        return { work,receipt:checkPath(path.join(work,'operation.json')),candidate:checkPath(path.join(work,'candidate.sqlite')),snapshot:checkPath(path.join(root,'canonical-snapshots',requestId,'snapshot')) };
    }
    function read(file) {
        if(fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) fail('shadow-operation-symlink');
        const record=readStrictJson(file); if(!record) return null;
        const { digest:checksum,...body }=record;
        if(body.format!=='host-shadow-operation-v1' || digest(body)!==checksum) fail('invalid-shadow-operation-receipt');
        return body;
    }
    function save(files,body) {
        const sealed={ ...body,digest:digest(body) }; fs.mkdirSync(files.work,{ recursive:true });
        publishDurable(files.receipt,Buffer.from(canonical(sealed))); return body;
    }
    async function lifecycleOperation(id,requestId,action) {
        owned(); const files=paths(id,requestId),parent=path.dirname(files.work); fs.mkdirSync(parent,{ recursive:true });
        const lease=acquireCampaignOperationLease(root,id);
        try { return await action(files); } finally { lease.release(); }
    }
    function legacyInventory(id) {
        if(!fs.existsSync(directory) || fs.lstatSync(directory).isSymbolicLink()) fail('legacy-campaign-directory-required');
        const keys=new Set();
        for(const entry of fs.readdirSync(directory,{ withFileTypes:true })) {
            const match=entry.name.match(/^([a-zA-Z0-9_-]+)(?:\.state)?\.json$/);
            if(match) { if(!entry.isFile() || entry.isSymbolicLink()) fail('legacy-inventory-symlink'); keys.add(match[1]); }
        }
        if(!keys.has(id)) fail('legacy-campaign-not-found');
        catalog.classifyLegacyInventory([...keys]);
        const binding=catalog.read().entries.find(row=>row.storageKey===id);
        if(binding.campaignId || binding.phase!=='legacy-known') fail('legacy-shadow-initialization-unavailable');
        return binding;
    }
    function publicStatus(record) {
        let selected;
        if(['published','preparing','prepared','converting','ready','aborting','aborted'].includes(record.phase)) {
            try { selected=authority.resolve(record.storageKey); }
            catch(error) { selected={ selection:'recovery-only',code:error.code ?? error.message }; }
        }
        return { format:record.format,storageKey:record.storageKey,requestId:record.requestId,phase:record.phase,report:record.report ?? null,final:record.final ?? null,
            ...(selected?{ authority:selected }:{}),cutover:record.cutover?{ stage:record.cutover.stage,preArtifact:record.cutover.preArtifact,cutoverArtifact:record.cutover.cutoverArtifact }:null,productionCutoverEnabled:cutoverEnabled };
    }
    function preview(id,{ requestId }) { return withCampaignLock(id,()=>{
        owned(); const files=paths(id,requestId),old=read(files.receipt);
        if(old) { if(old.storageKey!==id || old.requestId!==requestId) fail('shadow-operation-binding-conflict'); if(old.phase!=='previewing') return publicStatus(old); }
        const locator=legacyInventory(id),base=old ?? { format:'host-shadow-operation-v1',storageKey:id,requestId,incarnation:locator.incarnation,phase:'previewing' };
        save(files,base); boundary('preview-intent');
        try {
            const captured=fs.existsSync(files.snapshot)?{ manifest:validateHostSourceSnapshot(files.snapshot) }:captureHostShadowSource({ ...options(id),artifactKey:requestId },lifetimeLease);
            const source=readShadowSource(options(id));
            if(digest([captured.manifest.sources,captured.manifest.objects])!==source.fingerprint) fail('shadow-preview-source-moved');
            const candidate=prepareShadowCandidate({ file:files.candidate,snapshot:files.snapshot,incarnation:locator.incarnation,source });
            const report={ status:'verified',blockers:[],sourceFingerprint:source.fingerprint,sourceHead:source.head,manifest:captured.manifest.digest,
                adoptionDigest:candidate.binding.adoptionDigest,semanticDigest:candidate.verification.semanticDigest,owners:'legacy-runtime',rollbackBoundary:'before-first-new-owner-core-write',
                mappingDecisions:candidate.mappingReport.decisions,adoptedFields:candidate.mappingReport.fields,identityMappings:candidate.mappingReport.mappings,
                sourceVersions:captured.manifest.sources.map(({ path,presence,hash,bytes })=>({ path,presence,hash,bytes })),objects:captured.manifest.objects.map(({ reference,required,hash,bytes })=>({ reference,required,hash,bytes })),
                snapshot:files.snapshot,recoveryDirectory:files.work };
            const reportDigest=digest(report),record=save(files,{ ...base,phase:'previewed',binding:candidate.binding,report:{ ...report,digest:reportDigest } });
            boundary('preview-complete'); return publicStatus(record);
        } catch(error) {
            if(read(files.receipt)?.phase==='previewed') throw error;
            save(files,{ ...base,phase:'blocked',report:{ status:'blocked',blockers:[{ code:error.code ?? error.message,findings:error.findings ?? [] }] } });
            throw error;
        }
    }); }
    function publish(id,{ requestId,previewDigest }) { return withCampaignLock(id,()=>{
        owned(); const files=paths(id,requestId); let record=read(files.receipt);
        if(!record || record.storageKey!==id || record.requestId!==requestId || record.report?.digest!==previewDigest || !['previewed','publishing','published'].includes(record.phase)) fail('verified-shadow-preview-required');
        if(record.phase==='published') return publicStatus(record);
        const committed=catalog.read()?.entries.find(row=>row.storageKey===id);
        if(record.phase==='publishing' && committed?.phase==='ready' && committed.operation===requestId && ['campaignId','adoptionDigest','incarnation','generation','nonce'].every(key=>committed[key]===record.binding[key])) {
            const selected=authority.resolve(id);
            if(!selected.adopted || selected.storage.campaignId!==record.binding.campaignId) fail('shadow-publication-binding-conflict');
            record=save(files,{ ...record,phase:'published' }); return publicStatus(record);
        }
        const source=readShadowSource(options(id,record.sourceOwner));
        if(source.fingerprint!==record.report.sourceFingerprint || source.head!==record.report.sourceHead) fail('shadow-preview-source-moved');
        validateHostSourceSnapshot(files.snapshot);
        const current=catalog.read(),entry=current.entries.find(row=>row.storageKey===id);
        if(!entry || entry.incarnation!==record.incarnation || entry.campaignId && entry.campaignId!==record.binding.campaignId) fail('shadow-publication-binding-conflict');
        const rootKey=record.rootKey ?? requestId,generationRoot=checkPath(path.join(root,'live-campaigns',rootKey,'generations',record.binding.generation)),dbFile=checkPath(path.join(generationRoot,'campaign.sqlite'));
        record=save(files,{ ...record,phase:'publishing',rootKey }); boundary('shadow-publication-intent');
        if(entry.phase!=='adopting') {
            if(entry.phase!=='legacy-known') fail('shadow-publication-phase-conflict');
            catalog.replace(current.version,entries=>entries.map(row=>row.storageKey===id?{ ...row,...record.binding,rootKey,phase:'adopting',operation:requestId }:row));
        }
        boundary('shadow-catalog-fenced');
        fs.mkdirSync(generationRoot,{ recursive:true });
        if(!fs.existsSync(dbFile)) {
            if(!fs.existsSync(files.candidate)) fail('shadow-candidate-missing');
            fs.renameSync(files.candidate,dbFile);
        }
        const candidate=prepareShadowCandidate({ file:dbFile,snapshot:files.snapshot,incarnation:record.incarnation });
        if(canonical(candidate.binding)!==canonical(record.binding)) fail('shadow-candidate-binding-conflict');
        boundary('shadow-db-installed');
        const remainderFile=checkPath(path.join(generationRoot,'legacy','remainders.json')),bytes=Buffer.from(canonical(candidate.remainders));
        fs.mkdirSync(path.dirname(remainderFile),{ recursive:true });
        if(fs.existsSync(remainderFile)) { if(!fs.readFileSync(remainderFile).equals(bytes)) fail('shadow-remainder-publication-conflict'); }
        else publishDurable(remainderFile,bytes);
        const evidence=checkPath(path.join(generationRoot,'evidence','initial'));
        if(!fs.existsSync(evidence)) { fs.mkdirSync(path.dirname(evidence),{ recursive:true }); fs.cpSync(files.snapshot,evidence,{ recursive:true,errorOnExist:true }); }
        if(validateHostSourceSnapshot(evidence).digest!==record.report.manifest) fail('shadow-evidence-publication-conflict');
        const portable=checkPath(path.join(root,'live-campaigns',rootKey,'campaign.json')),portableBytes=Buffer.from(canonical({ format:'live-campaign-v1',...record.binding }));
        if(fs.existsSync(portable)) { if(!fs.readFileSync(portable).equals(portableBytes)) fail('shadow-portable-publication-conflict'); }
        else publishDurable(portable,portableBytes);
        boundary('shadow-portable-installed'); owned();
        if(readShadowSource(options(id,record.sourceOwner)).fingerprint!==record.report.sourceFingerprint) fail('shadow-preview-source-moved');
        const fenced=catalog.read(); catalog.replace(fenced.version,entries=>entries.map(row=>row.storageKey===id?{ ...row,phase:'ready' }:row));
        boundary('shadow-catalog-published');
        record=save(files,{ ...record,phase:'published' }); return publicStatus(record);
    }); }
    async function reshadow(id,{ requestId,freezeToken }) { return lifecycleOperation(id,requestId,async files=>{
        if(!freeze || typeof freezeToken!=='string') fail('campaign-freeze-required');
        let record=read(files.receipt);
        if(record && !['adopted-legacy','original-legacy'].includes(record.mode)) fail('retained-shadow-operation-conflict');
        if(record?.phase==='published') return publicStatus(record);
        if(record && record.phase!=='reshadowing') fail('retained-shadow-operation-conflict');
        if(record?.reshadow.stage==='release-freeze' && freeze.inspect(id).phase==='open' && freeze.inspect(id).releasedToken===freezeToken) {
            const selected=authority.resolve(id);
            if(Boolean(selected.legacyAdapter)!==Boolean(record.sourceOwner) || selected.stage!=='shadow' || selected.firstWrite || canonical(selected.storage)!==canonical(record.binding) || selected.controlGeneration!==record.reshadow.controlGeneration+1) fail('retained-shadow-control-conflict');
            return publicStatus(save(files,{ ...record,phase:'published',reshadow:{ ...record.reshadow,stage:'ready' } }));
        }
        if(!record) {
            const selected=authority.resolve(id);
            const originalLegacy=selected.adopted && !selected.legacyAdapter && selected.epoch===1 && selected.gate==='candidate';
            if(!selected.legacyAdapter && !originalLegacy || selected.stage!=='legacy' || !['ready','candidate'].includes(selected.gate) || selected.firstWrite) fail('retained-shadow-requires-ready-legacy-owner');
            const sourceOwner=originalLegacy?null:authority.legacySourceOwner(id),before=freeze.inspect(id);
            if(before.phase==='draining') await freeze.seal(id,{ token:freezeToken,verifyResolved:()=>assertSourceQuiescent(id,sourceOwner) });
            const fence=freeze.assertFrozen(id,freezeToken),source=readShadowSource(options(id,sourceOwner));
            record=save(files,{ format:'host-shadow-operation-v1',mode:originalLegacy?'original-legacy':'adopted-legacy',storageKey:id,requestId,incarnation:selected.storage.incarnation,binding:selected.storage,sourceOwner,phase:'reshadowing',
                reshadow:{ stage:'capture',controlGeneration:selected.controlGeneration,freezeToken,freezeDigest:fence,captureKey:requestId,sourceFingerprint:source.fingerprint,sourceHead:source.head } });
            boundary('retained-shadow-intent');
        }
        if(record.reshadow.freezeToken!==freezeToken) {
            const state=freeze.inspect(id),previous=record.reshadow;
            const pending=previous.pendingResume,predecessor=pending?.freezeToken===freezeToken?pending.previousToken:pending?.freezeToken ?? previous.freezeToken;
            if(state.resumeRequired || state.token!==freezeToken || state.resumedToken!==predecessor || !['draining','frozen'].includes(state.phase)) fail('retained-shadow-freeze-fence-moved');
            const source=readShadowSource(options(id,record.sourceOwner));
            if(source.fingerprint!==previous.sourceFingerprint || source.head!==previous.sourceHead) fail('retained-shadow-source-moved');
            if(pending?.freezeToken!==freezeToken) {
                record=save(files,{ ...record,reshadow:{ ...previous,pendingResume:{ previousToken:predecessor,freezeToken } } });
                boundary('retained-shadow-resume-intent');
            }
            if(state.phase==='draining') await freeze.seal(id,{ token:freezeToken,verifyResolved:()=>assertSourceQuiescent(id,record.sourceOwner) });
            record=save(files,{ ...record,reshadow:{ ...record.reshadow,pendingResume:null,stage:'capture',freezeToken,freezeDigest:freeze.assertFrozen(id,freezeToken),captureKey:randomUUID(),resumptions:[...(previous.resumptions ?? []),{ previousToken:previous.freezeToken,freezeToken }] } });
        }
        const entry=catalog.inspect(id),generationRoot=path.dirname(entry.dbFile),assertCurrent=()=>{
            owned();
            if(freeze.assertFrozen(id,freezeToken)!==record.reshadow.freezeDigest) fail('retained-shadow-fence-moved');
            if(record.sourceOwner) {
                if(canonical(authority.legacySourceOwner(id))!==canonical(record.sourceOwner)) fail('retained-shadow-fence-moved');
            } else {
                const selected=authority.resolve(id),generation=record.reshadow.controlGeneration;
                if(selected.legacyAdapter || selected.epoch!==1 || selected.firstWrite || canonical(selected.storage)!==canonical(record.binding) || !(selected.stage==='legacy' && selected.controlGeneration===generation || selected.stage==='shadow' && selected.controlGeneration===generation+1)) fail('retained-shadow-control-conflict');
            }
            assertSourceQuiescent(id,record.sourceOwner); const source=readShadowSource(options(id,record.sourceOwner));
            if(source.fingerprint!==record.reshadow.sourceFingerprint || source.head!==record.reshadow.sourceHead) fail('retained-shadow-source-moved');
        };
        const advance=patch=>{ record=save(files,{ ...record,reshadow:{ ...record.reshadow,...patch } }); };
        assertCurrent();
        if(record.reshadow.stage==='capture') {
            let snapshot=path.join(options(id,record.sourceOwner).artifactRoot,record.reshadow.captureKey,'snapshot');
            if(fs.existsSync(path.dirname(snapshot)) && !fs.existsSync(snapshot)) {
                advance({ abandonedCaptures:[...(record.reshadow.abandonedCaptures ?? []),record.reshadow.captureKey],captureKey:randomUUID() });
                snapshot=path.join(options(id,record.sourceOwner).artifactRoot,record.reshadow.captureKey,'snapshot');
            }
            const capture=fs.existsSync(snapshot)?{ manifest:validateHostSourceSnapshot(snapshot) }:(record.sourceOwner?captureFrozenAdoptedLegacySource:captureFrozenLegacySource)({ options:{ ...options(id,record.sourceOwner),artifactKey:record.reshadow.captureKey },lifetimeLease,freeze,freezeToken,assertOwner:assertCurrent,readHead:()=>readShadowSource(options(id)).head });
            if(capture.manifest.hostFence?.freezeToken!==freezeToken || digest([capture.manifest.sources,capture.manifest.objects])!==record.reshadow.sourceFingerprint) fail('retained-shadow-capture-conflict');
            advance({ stage:'begin',snapshot,manifest:capture.manifest.digest }); boundary('retained-shadow-captured');
        }
        if(record.reshadow.stage==='begin') {
            await withCampaignLock(id,()=>beginRetainedLegacyShadow({ file:entry.dbFile,binding:record.binding,controlGeneration:record.reshadow.controlGeneration,assertCurrent,originalLegacy:record.mode==='original-legacy' }));
            boundary('retained-shadow-sql-returned'); advance({ stage:'refresh' });
        }
        if(record.reshadow.stage==='refresh') {
            const compared=await authority.refreshShadow(id,{ snapshot:record.reshadow.snapshot,baselineSnapshot:path.join(generationRoot,'evidence/initial'),freezeToken });
            if(!compared.comparison.ready || compared.comparison.verification.status!=='verified') fail('retained-shadow-comparison-failed');
            const evidence=checkPath(path.join(generationRoot,'evidence','reshadow-'+record.reshadow.manifest));
            if(!fs.existsSync(evidence)) fs.cpSync(record.reshadow.snapshot,evidence,{ recursive:true,errorOnExist:true });
            if(validateHostSourceSnapshot(evidence).digest!==record.reshadow.manifest) fail('retained-shadow-evidence-conflict');
            const manifest=validateHostSourceSnapshot(record.reshadow.snapshot),body={ status:'verified',blockers:[],sourceFingerprint:record.reshadow.sourceFingerprint,sourceHead:record.reshadow.sourceHead,manifest:manifest.digest,adoptionDigest:record.binding.adoptionDigest,semanticDigest:compared.comparison.verification.semanticDigest,owners:'legacy-runtime',identity:'retained-canonical-map',sourceVersions:manifest.sources.map(({ path,presence,hash,bytes })=>({ path,presence,hash,bytes })) };
            record=save(files,{ ...record,report:{ ...body,digest:digest(body) },reshadow:{ ...record.reshadow,stage:'release-freeze' } }); boundary('retained-shadow-compared');
        }
        assertCurrent(); freeze.releaseReady(id,{ token:freezeToken,assertReady:()=>assertSourceQuiescent(id,record.sourceOwner) }); boundary('retained-shadow-freeze-released');
        return publicStatus(save(files,{ ...record,phase:'published',reshadow:{ ...record.reshadow,stage:'ready' } }));
    }); }
    async function prepare(id,{ requestId,freezeToken }) { return lifecycleOperation(id,requestId,async files=>{
        if(!freeze || typeof freezeToken!=='string') fail('campaign-freeze-required');
        let record=read(files.receipt);
        if(!record || !['published','preparing','prepared'].includes(record.phase)) fail('published-shadow-required');
        const selected=authority.resolve(id);
        if(selected.stage!=='shadow' || selected.legacyAdapter!==Boolean(record.sourceOwner) || canonical(selected.storage)!==canonical(record.binding)) fail('shadow-preparation-binding-conflict');
        assertSourceQuiescent(id,record.sourceOwner);
        const before=freeze.inspect(id);
        if(before.phase==='draining') await freeze.seal(id,{ token:freezeToken,verifyResolved:()=>assertSourceQuiescent(id,record.sourceOwner) });
        const fence=freeze.assertFrozen(id,freezeToken);
        if(record.phase==='prepared' && record.final.freezeDigest===fence) {
            const source=readShadowSource(options(id,record.sourceOwner)),backlog=authority.observeShadow(id);
            if(source.fingerprint!==record.final.sourceFingerprint || source.head!==record.final.sourceHead || !backlog.ready) fail('prepared-shadow-source-moved');
            return publicStatus(record);
        }
        const entry=catalog.inspect(id),generationRoot=path.dirname(entry.dbFile),baselineSnapshot=path.join(generationRoot,'evidence','initial');
        record=save(files,{ ...record,phase:'preparing',freezeToken,freezeDigest:fence }); boundary('final-freeze-sealed');
        if(!authority.observeShadow(id).ready) {
            const refreshId=randomUUID(),capture=record.sourceOwner?captureFrozenAdoptedLegacySource({ options:{ ...options(id,record.sourceOwner),artifactKey:refreshId },lifetimeLease,freeze,freezeToken,assertOwner:()=>{ if(canonical(authority.legacySourceOwner(id))!==canonical(record.sourceOwner)) fail('adopted-legacy-source-owner-moved'); } }):captureHostShadowSource({ ...options(id),artifactKey:refreshId },lifetimeLease),snapshot=path.join(options(id,record.sourceOwner).artifactRoot,refreshId,'snapshot');
            const refreshed=await authority.refreshShadow(id,{ snapshot,baselineSnapshot,freezeToken });
            if(!refreshed.comparison.ready) fail('shadow-final-refresh-not-ready');
            const evidence=checkPath(path.join(generationRoot,'evidence','refresh-'+capture.manifest.digest));
            if(!fs.existsSync(evidence)) fs.cpSync(snapshot,evidence,{ recursive:true,errorOnExist:true });
            if(validateHostSourceSnapshot(evidence).digest!==capture.manifest.digest) fail('shadow-refresh-evidence-mismatch');
        }
        const finalId=randomUUID(),captured=captureFinalLiveSource({ options:{ ...options(id,record.sourceOwner),artifactKey:finalId },lifetimeLease,freeze,freezeToken,
            readHead:()=>readShadowSource(options(id,record.sourceOwner)).head,readBacklog:()=>authority.observeShadow(id) });
        const snapshot=path.join(options(id,record.sourceOwner).artifactRoot,finalId,'snapshot'),comparison=authority.verifyShadow(id,{ snapshot,baselineSnapshot });
        if(!comparison.ready || comparison.verification.status!=='verified') fail('final-shadow-comparison-failed');
        const evidence=checkPath(path.join(generationRoot,'evidence','final-'+captured.manifest.digest)); fs.cpSync(snapshot,evidence,{ recursive:true,errorOnExist:true });
        boundary('final-source-compared');
        const source=readShadowSource(options(id,record.sourceOwner));
        if(freeze.assertFrozen(id,freezeToken)!==fence || digest([captured.manifest.sources,captured.manifest.objects])!==source.fingerprint || !authority.observeShadow(id).ready) fail('prepared-shadow-source-moved');
        record=save(files,{ ...record,phase:'prepared',final:{ snapshot:evidence,manifest:captured.manifest.digest,semanticDigest:comparison.verification.semanticDigest,sourceFingerprint:source.fingerprint,sourceHead:source.head,freezeDigest:fence,freezeToken } });
        boundary('final-preparation-published'); return publicStatus(record);
    }); }
    async function renewConversionFence(id,files,record,freezeToken) {
        const current=freeze.inspect(id),prior=record.final;
        const previousToken=record.pendingResume?.freezeToken ?? prior.freezeToken;
        if(current.resumeRequired || !['draining','frozen'].includes(current.phase) || current.resumedToken!==previousToken || current.token!==freezeToken) fail('cutover-freeze-fence-moved');
        const operation=record.cutover,newRoot=checkPath(path.join(root,'live-campaigns',operation.rootKey,'generations',operation.binding.generation)),newDb=path.join(newRoot,'campaign.sqlite');
        // A staged copy may still carry the old binding before commit-sql. Inspect
        // both expected bindings only at that explicitly recorded boundary.
        const assertResolved=()=>{
            owned(); assertSourceQuiescent(id,record.sourceOwner);
            const source=readShadowSource(options(id,record.sourceOwner));
            if(source.fingerprint!==prior.sourceFingerprint || source.head!==prior.sourceHead) fail('cutover-final-source-moved');
            validateHostSourceSnapshot(prior.snapshot);
            const committed=!['preparing-control','pre-backup','pre-proof','stage-generation','commit-sql'].includes(operation.stage);
            if(committed) return assertResumableCutover({ file:newDb,binding:operation.binding,sourceDigest:prior.manifest });
            return assertResumableCutover({ file:operation.oldDb,binding:record.binding,sourceDigest:prior.manifest });
        };
        assertResolved();
        if(current.phase==='draining') await freeze.seal(id,{ token:freezeToken,verifyResolved:assertResolved });
        const fence=freeze.assertFrozen(id,freezeToken);
        if(!record.pendingResume || record.pendingResume.freezeToken!==freezeToken) record=save(files,{ ...record,pendingResume:{ artifactKey:randomUUID(),freezeToken,freezeDigest:fence } });
        const pending=record.pendingResume,snapshot=path.join(options(id,record.sourceOwner).artifactRoot,pending.artifactKey,'snapshot');
        const witness=fs.existsSync(snapshot)?validateHostSourceSnapshot(snapshot):captureResumedCutoverSource({ options:{ ...options(id,record.sourceOwner),artifactKey:pending.artifactKey },lifetimeLease,freeze,freezeToken,
            sourceFingerprint:prior.sourceFingerprint,sourceHead:prior.sourceHead,readSource:()=>readShadowSource(options(id,record.sourceOwner)),assertResolved,originalManifest:prior.manifest }).manifest;
        if(witness.hostFence?.freezeToken!==freezeToken || witness.hostFence?.freezeDigest!==fence || witness.hostFence?.originalManifest!==prior.manifest || digest([witness.sources,witness.objects])!==prior.sourceFingerprint) fail('cutover-resume-witness-conflict');
        // Existing immutable SQL readiness remains closed by the durable host
        // freeze until both original artifacts have been restored again.
        for(const [artifact,proof] of [[operation.preArtifact,operation.preProof],[operation.cutoverArtifact,operation.cutoverProof]]) if(proof) {
            const result=await proveLiveRecoveryArtifact({ backup:artifact,unavailableRoots:[root,...Object.values(sourceOptions.assetRoots ?? {})].map(value=>path.resolve(value)),forbiddenRoots:[process.cwd()] });
            record=save(files,{ ...record,recoveryWorkspaces:[...(record.recoveryWorkspaces ?? []),result.workspace] });
            if(canonical(result.proof)!==canonical(proof)) fail('cutover-resume-recovery-proof-conflict');
        }
        assertResolved(); if(freeze.assertFrozen(id,freezeToken)!==fence) fail('cutover-freeze-fence-moved');
        record=save(files,{ ...record,pendingResume:null,final:{ ...prior,freezeToken,freezeDigest:fence,resumeSnapshot:snapshot,resumeManifest:witness.digest,
            resumptions:[...(prior.resumptions ?? []),{ previousToken:prior.freezeToken,freezeToken,freezeDigest:fence,manifest:witness.digest }] } });
        boundary('conversion-fence-renewed'); return record;
    }
    async function convert(id,{ requestId,freezeToken }) { return lifecycleOperation(id,requestId,async files=>{
        if(!cutoverEnabled) fail('production-cutover-not-enabled');
        let record=read(files.receipt);
        if(!record || !['prepared','converting','ready'].includes(record.phase)) fail('final-preparation-required');
        if(record.phase==='ready') return publicStatus(record);
        if(record.phase==='converting' && record.final.freezeToken!==freezeToken) record=await renewConversionFence(id,files,record,freezeToken);
        const final=record.final;
        if(record.cutover?.stage==='release-freeze') {
            const released=freeze.inspect(id),selected=authority.resolve(id);
            if(released.phase==='open' && released.releasedToken===freezeToken && canonical(selected.storage)===canonical(record.cutover.binding) && selected.gate==='ready' && ['sqlite','retired'].includes(selected.stage)) {
                return publicStatus(save(files,{ ...record,phase:'ready',cutover:{ ...record.cutover,stage:'ready' } }));
            }
        }
        if(!freeze || freezeToken!==final.freezeToken || freeze.assertFrozen(id,freezeToken)!==final.freezeDigest) fail('cutover-freeze-fence-moved');
        const sourceCurrent=()=>{
            owned(); if(freeze.assertFrozen(id,freezeToken)!==final.freezeDigest) fail('cutover-freeze-fence-moved');
            const source=readShadowSource(options(id,record.sourceOwner));
            if(source.fingerprint!==final.sourceFingerprint || source.head!==final.sourceHead) fail('cutover-final-source-moved');
            const entry=catalog.read()?.entries.find(row=>row.storageKey===id);
            if(!entry || entry.campaignId!==record.binding.campaignId || entry.adoptionDigest!==record.binding.adoptionDigest || entry.incarnation!==record.incarnation || !['ready','adopting'].includes(entry.phase)) fail('cutover-catalog-binding-moved');
        };
        sourceCurrent(); validateHostSourceSnapshot(final.snapshot);
        if(!record.cutover) {
            const entry=catalog.inspect(id),generation=randomUUID(),nonce=randomUUID();
            record=save(files,{ ...record,phase:'converting',cutover:{ stage:'preparing-control',oldDb:entry.dbFile,rootKey:entry.binding.rootKey,
                binding:{ ...record.binding,generation,nonce },preArtifact:path.join(files.work,'pre-cutover'),cutoverArtifact:path.join(files.work,'cutover-generation') } });
        }
        let operation=record.cutover;
        const advance=patch=>{ operation={ ...operation,...patch }; record=save(files,{ ...record,phase:'converting',cutover:operation }); };
        const oldGeneration=path.dirname(operation.oldDb),newGeneration=checkPath(path.join(root,'live-campaigns',operation.rootKey,'generations',operation.binding.generation)),newDb=checkPath(path.join(newGeneration,'campaign.sqlite'));
        if(operation.stage==='preparing-control') {
            await withCampaignLock(id,()=>prepareVerifiedCutover({ file:operation.oldDb,binding:record.binding,source:readShadowSource(options(id,record.sourceOwner)),manifest:final.manifest,
                remainderDigest:hash(fs.readFileSync(checkPath(path.join(oldGeneration,'legacy','remainders.json')))),assertCurrent:sourceCurrent }));
            boundary('sql-preparation-returned');
            advance({ stage:'pre-backup' }); boundary('cutover-control-prepared');
        }
        if(operation.stage==='pre-backup') {
            if(!fs.existsSync(operation.preArtifact)) await authority.backupGeneration(id,{ destination:operation.preArtifact,freezeToken });
            const manifest=verifyLiveBackup(operation.preArtifact);
            if(manifest.state.storage.generation!==record.binding.generation || manifest.state.campaign!==record.binding.campaignId || manifest.state.storage.gate!=='frozen') fail('pre-cutover-artifact-binding-conflict');
            advance({ stage:'pre-proof',preArtifactDigest:manifest.digest }); boundary('pre-cutover-artifact-published');
        }
        const unavailableRoots=[root,...Object.values(sourceOptions.assetRoots ?? {})].map(value=>path.resolve(value));
        if(operation.stage==='pre-proof') {
            const result=await proveLiveRecoveryArtifact({ backup:operation.preArtifact,unavailableRoots,forbiddenRoots:[process.cwd()] }); sourceCurrent();
            advance({ stage:'stage-generation',preProof:result.proof,preProofWorkspace:result.workspace }); boundary('pre-cutover-restore-proved');
        }
        if(operation.stage==='stage-generation') {
            await withCampaignLock(id,()=>{
                sourceCurrent(); const current=catalog.read();
                catalog.replace(current.version,entries=>entries.map(row=>row.storageKey===id?{ ...row,phase:'adopting',pendingGeneration:operation.binding.generation,operation:requestId }:row));
                authority.closeCampaign(id);
                stageLiveBackupRestore({ backup:operation.preArtifact,restoreRoot:newGeneration,resume:true });
            });
            advance({ stage:'commit-sql' }); boundary('cutover-generation-staged');
        }
        if(operation.stage==='commit-sql') {
            await withCampaignLock(id,()=>commitVerifiedCutover({ file:newDb,binding:record.binding,generation:operation.binding.generation,nonce:operation.binding.nonce,preProof:operation.preProof,sourceDigest:final.manifest,assertCurrent:sourceCurrent }));
            boundary('sql-cutover-returned');
            advance({ stage:'publish-generation' }); boundary('whole-core-cutover-committed');
        }
        if(operation.stage==='publish-generation') {
            await withCampaignLock(id,()=>{
                sourceCurrent();
                const portable=checkPath(path.join(root,'live-campaigns',operation.rootKey,'campaign.json'));
                publishDurable(portable,Buffer.from(canonical({ format:'live-campaign-v1',...operation.binding })));
                const current=catalog.read(); catalog.replace(current.version,entries=>entries.map(row=>row.storageKey===id?{ ...row,...operation.binding,phase:'ready',pendingGeneration:null }:row));
                authority.closeCampaign(id);
            });
            advance({ stage:'cutover-backup' }); boundary('cutover-generation-published');
        }
        if(operation.stage==='cutover-backup') {
            if(!fs.existsSync(operation.cutoverArtifact)) await authority.backupGeneration(id,{ destination:operation.cutoverArtifact,freezeToken });
            const manifest=verifyLiveBackup(operation.cutoverArtifact);
            if(manifest.state.storage.generation!==operation.binding.generation || manifest.state.campaign!==record.binding.campaignId || manifest.state.storage.gate!=='recovery' || manifest.state.control.some(row=>row.stage!=='sqlite' || row.first_write)) fail('cutover-artifact-binding-conflict');
            advance({ stage:'cutover-proof',cutoverArtifactDigest:manifest.digest }); boundary('cutover-artifact-published');
        }
        if(operation.stage==='cutover-proof') {
            const result=await proveLiveRecoveryArtifact({ backup:operation.cutoverArtifact,unavailableRoots,forbiddenRoots:[process.cwd()] }); sourceCurrent();
            advance({ stage:'open-readiness',cutoverProof:result.proof,cutoverProofWorkspace:result.workspace }); boundary('cutover-restore-proved');
        }
        if(operation.stage==='open-readiness') {
            const priorFile=checkPath(path.join(operation.preArtifact,'evidence/readiness.json')),previousEvidence=fs.existsSync(priorFile)?fs.readFileSync(priorFile):undefined;
            if(previousEvidence && canonical(JSON.parse(previousEvidence.toString('utf8')))!==canonical(readRetainedReadiness({ file:operation.oldDb,binding:record.binding }))) fail('recutover-previous-readiness-conflict');
            await withCampaignLock(id,()=>publishWholeCoreReadiness({ generationRoot:newGeneration,binding:operation.binding,sourceDigest:final.manifest,preProof:operation.preProof,cutoverProof:operation.cutoverProof,previousEvidence,assertCurrent:sourceCurrent }));
            boundary('sql-readiness-returned');
            advance({ stage:'release-freeze' }); boundary('sql-readiness-opened');
        }
        if(operation.stage==='release-freeze') {
            if(final.resumeSnapshot) {
                const evidence=checkPath(path.join(newGeneration,'evidence','resume-'+final.resumeManifest));
                if(!fs.existsSync(evidence)) fs.cpSync(final.resumeSnapshot,evidence,{ recursive:true,errorOnExist:true });
                if(validateHostSourceSnapshot(evidence).digest!==final.resumeManifest) fail('cutover-resume-evidence-conflict');
                authority.closeCampaign(id);
            }
            const current=freeze.inspect(id);
            if(current.phase==='frozen') freeze.releaseReady(id,{ token:freezeToken,assertReady:()=>authority.assertQuiescent(id) });
            else if(current.phase!=='open' || current.releasedToken!==freezeToken) fail('cutover-freeze-release-conflict');
            boundary('cutover-freeze-released');
            record=save(files,{ ...record,phase:'ready',cutover:{ ...operation,stage:'ready' } });
        }
        return publicStatus(record);
    }); }
    async function abort(id,{ requestId,freezeToken }) { return lifecycleOperation(id,requestId,async files=>{
        let record=read(files.receipt);
        if(!record || !['published','prepared','aborting','aborted'].includes(record.phase) || record.storageKey!==id || record.cutover) fail('shadow-abort-unavailable');
        if(record.phase==='aborted') return publicStatus(record);
        if(!freeze || typeof freezeToken!=='string') fail('campaign-freeze-required');
        const sourceCurrent=()=>{
            owned(); assertSourceQuiescent(id,record.sourceOwner);
            if(record.abort) {
                const source=readShadowSource(options(id,record.sourceOwner));
                if(source.fingerprint!==record.abort.sourceFingerprint || source.head!==record.abort.sourceHead) fail('shadow-abort-source-moved');
            }
        };
        const current=freeze.inspect(id);
        if(record.abort && current.phase==='open' && current.releasedToken===freezeToken && record.abort.stage==='release-freeze') {
            const selected=authority.resolve(id);
            if(selected.stage!=='legacy' || canonical(selected.storage)!==canonical(record.binding) || selected.controlGeneration!==record.abort.controlGeneration+1) fail('shadow-abort-control-conflict');
            record=save(files,{ ...record,phase:'aborted',abort:{ ...record.abort,stage:'ready' } }); return publicStatus(record);
        }
        if(record.abort && record.abort.freezeToken!==freezeToken && (current.resumedToken!==record.abort.freezeToken || current.token!==freezeToken || current.resumeRequired)) fail('campaign-freeze-fence-conflict');
        sourceCurrent(); if(current.phase==='draining') await freeze.seal(id,{ token:freezeToken,verifyResolved:sourceCurrent });
        const fence=freeze.assertFrozen(id,freezeToken),entry=catalog.inspect(id);
        if(canonical(Object.fromEntries(Object.keys(record.binding).map(key=>[key,entry.binding[key]])))!==canonical(record.binding)) fail('shadow-abort-binding-conflict');
        if(!record.abort) {
            const selected=authority.resolve(id),source=readShadowSource(options(id,record.sourceOwner));
            if(selected.stage!=='shadow' || selected.firstWrite) fail('shadow-abort-requires-unwritten-candidate');
            record=save(files,{ ...record,phase:'aborting',abort:{ stage:'commit',controlGeneration:selected.controlGeneration,freezeToken,freezeDigest:fence,sourceFingerprint:source.fingerprint,sourceHead:source.head } }); boundary('shadow-abort-intent');
        } else if(record.abort.freezeToken!==freezeToken) record=save(files,{ ...record,abort:{ ...record.abort,freezeToken,freezeDigest:fence,resumptions:[...(record.abort.resumptions ?? []),{ previousToken:record.abort.freezeToken,freezeToken,freezeDigest:fence }] } });
        const assertCurrent=()=>{ sourceCurrent(); if(freeze.assertFrozen(id,freezeToken)!==record.abort.freezeDigest || canonical(catalog.inspect(id).binding)!==canonical(entry.binding)) fail('shadow-abort-fence-moved'); };
        if(record.abort.stage==='commit') {
            await withCampaignLock(id,()=>abortShadowCandidate({ file:entry.dbFile,binding:record.binding,controlGeneration:record.abort.controlGeneration,assertCurrent }));
            boundary('shadow-abort-sql-returned'); record=save(files,{ ...record,abort:{ ...record.abort,stage:'release-freeze' } });
        }
        assertCurrent(); authority.closeCampaign(id);
        freeze.releaseReady(id,{ token:freezeToken,assertReady:()=>{ sourceCurrent(); const selected=authority.resolve(id); if(selected.stage!=='legacy' || selected.firstWrite || selected.controlGeneration!==record.abort.controlGeneration+1) fail('shadow-abort-control-conflict'); } });
        boundary('shadow-abort-freeze-released');
        record=save(files,{ ...record,phase:'aborted',abort:{ ...record.abort,stage:'ready' } }); return publicStatus(record);
    }); }
    function status(id,{ requestId }) { owned(); const record=read(paths(id,requestId).receipt); if(!record || record.storageKey!==id) fail('unknown-shadow-operation'); return publicStatus(record); }
    function resume(id,input) { const record=read(paths(id,input.requestId).receipt); return record?.phase==='reshadowing'?reshadow(id,input):['aborting','aborted'].includes(record?.phase)?abort(id,input):['converting','ready'].includes(record?.phase)?convert(id,input):record?.phase==='preparing' || record?.phase==='prepared'?prepare(id,input):publish(id,input); }
    return Object.freeze({ preview,publish,prepare,convert,reshadow,abort,status,resume });
}
