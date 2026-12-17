import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createStorageCatalog } from '../canonicalAdoption/storageCatalog.js';
import { openAuthorityRepository } from '../../repositories/live/AuthorityRouterRepository.js';
import { canonical,hash,fail } from '../../repositories/live/value.js';
import { parseStrictJson,readExact,byteVersion } from '../../lib/durablePublication.js';
import { reconcileCanonicalEffects } from './reconcileEffects.js';
import { withCampaignLock } from '../../lib/writeLock.js';
import { readShadowSource } from '../canonicalAdoption/shadowSource.js';
import { collectLiveRecoveryMembers } from './recoveryMembers.js';
import { backupLiveGeneration } from './backup.js';
import { exportCanonicalStory,exportCanonicalState } from './storyExport.js';
import { verifyRecoveryEvidence } from '../canonicalAdoption/recoveryEvidence.js';
import { createLiveBackupCatalog } from './backupCatalog.js';
import { readRestoredGenerationAsset,generationAssetLocation } from './generationAssets.js';
import { adoptedLegacySourceFiles } from '../canonicalAdoption/adoptedLegacySource.js';

/** The catalog locates/fences storage; only the opened SQL control rows select an owner. */
export function createAuthorityRouter({ dataRoot,guardWrite=()=>{},remainderFamilies=()=>[],sourceOptions={},maxConnections=16,recoveryFence=()=>fail('host-recovery-fence-required'),admissionFence=()=>fail('host-admission-fence-required') }) {
    const root=path.resolve(dataRoot),catalog=createStorageCatalog(root),connections=new Map();
    const backups=createLiveBackupCatalog({ dataRoot:root });
    if(!Number.isSafeInteger(maxConnections) || maxConnections<1 || maxConnections>256) fail('invalid-campaign-connection-limit');
    let accessSequence=0;
    function makeRoom() {
        if(connections.size<maxConnections) return;
        const idle=[...connections].filter(([,connection])=>!connection.pins).sort((a,b)=>a[1].lastUsed-b[1].lastUsed)[0];
        if(!idle) fail('campaign-connection-capacity');
        idle[1].repository.close(); connections.delete(idle[0]);
    }
    function withCampaignConnection(storageKey,action) {
        const selected=resolve(storageKey),connection=selected.adopted?connections.get(storageKey):null;
        if(!connection) return action();
        connection.pins++;
        try {
            const result=action();
            if(result && typeof result.then==='function') return result.finally(()=>{ connection.pins--; });
            connection.pins--; return result;
        } catch(error) { connection.pins--; throw error; }
    }
    const serial=(storageKey,action)=>withCampaignLock(storageKey,()=>withCampaignConnection(storageKey,action));
    const approvedFamilies=new Set(['npcs','locations','mod-enemies-instances','metadata','lore','entities','facts','timeline','divergence','archive.index','archive.chapters','archive.presentation','relationship-memory.npc-to-mc','relationship-memory.npc-to-npc','overworld']);
    const assertFamily=family=>{ if(!approvedFamilies.has(family) && !remainderFamilies().includes(family)) fail('unknown-live-remainder-family'); };
    function resolve(storageKey) {
        if (typeof storageKey!=='string' || !/^[a-zA-Z0-9_-]+$/.test(storageKey)) fail('invalid-storage-key');
        const document=catalog.read(),entry=document?.entries.find(row=>row.storageKey===storageKey);
        if (!entry) {
            if (fs.existsSync(path.join(root,'authority',storageKey+'.authority.json'))) fail('unbound-authority-evidence');
            if (document?.entries.some(row=>row.campaignId)) fail('unknown-storage-incarnation');
            return { selection:'legacy',adopted:false,stage:'legacy',storageKey };
        }
        const inspected=catalog.inspect(storageKey);
        if (!entry.campaignId) {
            if (inspected.status!=='legacy') fail('campaign-lifecycle-closed');
            return { selection:'legacy',adopted:false,stage:'legacy',storageKey,incarnation:entry.incarnation };
        }
        if (inspected.status==='closed') fail('campaign-lifecycle-closed');
        if (!entry.nonce || inspected.portable.nonce!==entry.nonce) fail('adopted-currentness-binding-mismatch');
        const binding=Object.fromEntries(['campaignId','adoptionDigest','incarnation','generation','nonce'].map(key=>[key,entry[key]])),stat=fs.statSync(inspected.dbFile),key=canonical([inspected.dbFile,binding,{ device:stat.dev,inode:stat.ino,birthtime:stat.birthtimeMs }]);
        let connection=connections.get(storageKey);
        if (connection?.key!==key) {
            if(connection?.pins) fail('campaign-generation-in-use');
            connection?.repository.close(); connections.delete(storageKey);
            makeRoom();
            connection={ key,binding,pins:0,lastUsed:++accessSequence,fileIdentity:{ device:stat.dev,inode:stat.ino,birthtime:stat.birthtimeMs },generationRoot:path.dirname(inspected.dbFile),repository:openAuthorityRepository({ file:inspected.dbFile,binding,guardWrite:()=>guardWrite(storageKey) }) }; connections.set(storageKey,connection);
            try {
                const adoption=connection.repository.adoptionEvidence();
                connection.evidenceManifests=verifyRecoveryEvidence(path.join(connection.generationRoot,'evidence'));
                if(!connection.evidenceManifests.includes(adoption.manifest)) fail('missing-bound-adoption-source-evidence');
            } catch(error) { connection.repository.close(); connections.delete(storageKey); throw error; }
        }
        connection.lastUsed=++accessSequence;
        const status=connection.repository.status();
        if(['sqlite','retired'].includes(status.stage) && status.gate==='ready' || status.legacyAdapter && ['ready','candidate'].includes(status.gate)) {
            const evidenceFile=path.join(connection.generationRoot,'evidence','readiness.json');
            if(fs.existsSync(evidenceFile) && fs.lstatSync(evidenceFile).isSymbolicLink()) fail('readiness-evidence-symlink');
            const evidence=readExact(evidenceFile);
            const expected=connection.repository.readinessEvidence();
            if(!evidence || canonical(parseStrictJson(evidence))!==canonical(expected)) fail('missing-bound-generation-readiness-evidence');
            if(!connection.evidenceManifests.includes(expected.sourceDigest)) fail('missing-bound-final-source-evidence');
        }
        if(['sqlite','retired'].includes(status.stage) && status.gate==='ready' && connection.repository.effects.pendingEffects().length) reconcileEffects(storageKey,connection);
        return { selection:['sqlite','retired'].includes(status.stage)?'sqlite':'legacy',adopted:true,storageKey,...status };
    }
    function reconcileEffects(storageKey,connection) {
        const expected=connection.repository.status();
        const assertCurrent=()=>{
            guardWrite(storageKey);
            const current=catalog.inspect(storageKey);
            if(current.status!=='check-sql-authority') fail('stale-storage-currentness');
            const stat=fs.statSync(current.dbFile),sql=connection.repository.status();
            if(expected.gate!=='ready' || !['sqlite','retired'].includes(expected.stage) || ['gate','stage','epoch','controlGeneration'].some(key=>sql[key]!==expected[key]) || current.dbFile!==path.join(connection.generationRoot,'campaign.sqlite') || canonical({ device:stat.dev,inode:stat.ino,birthtime:stat.birthtimeMs })!==canonical(connection.fileIdentity) || ['campaignId','adoptionDigest','incarnation','generation','nonce'].some(key=>current.binding[key]!==connection.binding[key] || sql.storage[key]!==connection.binding[key])) fail('stale-storage-currentness');
        };
        reconcileCanonicalEffects({ repository:connection.repository.effects,generationRoot:connection.generationRoot,assertCurrent });
    }
    function readStory(storageKey,options) {
        const selected=resolve(storageKey);
        if (selected.selection!=='sqlite') fail('candidate-authority-unavailable');
        return connections.get(storageKey).repository.readStory(options);
    }
    function readAsset(storageKey,reference,currentness) {
        const selected=resolve(storageKey); if(!(selected.selection==='sqlite' && selected.gate==='ready' || selected.legacyAdapter && ['ready','candidate'].includes(selected.gate))) fail('core-readiness-closed');
        if(currentness?.storageToken!==undefined) {
            if(!selected.legacyAdapter || currentness.storageToken!==adoptedLegacy(storageKey,selected).stateToken().storageToken) fail('stale-storage-currentness');
        } else if(currentness && (currentness.generation!==selected.storage.generation || currentness.nonce!==selected.storage.nonce)) fail('stale-storage-currentness');
        const connection=connections.get(storageKey),parentBackupDigest=connection.repository.recovery.restoredAssetSource(),location=generationAssetLocation({ generationRoot:connection.generationRoot,parentBackupDigest,storageKey,reference });
        if(!/\.(?:png|jpe?g|webp|gif|avif|bmp)$/i.test(location.relative)) fail('unsupported-campaign-image-type');
        const restored=readRestoredGenerationAsset({ generationRoot:connection.generationRoot,parentBackupDigest,storageKey,reference });
        if(restored) return { ...restored,type:path.extname(location.relative) };
        const assetRoot=location.group==='portraits'?sourceOptions.assetRoots?.portraits:root;
        if(!assetRoot) fail('asset-root-required');
        let file=path.resolve(assetRoot); if(fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) fail('recovery-member-symlink');
        for(const part of location.relative.split('/')) { file=path.join(file,part); if(fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) fail('recovery-member-symlink'); }
        if(!fs.existsSync(file)) fail('campaign-image-not-found');
        const bytes=fs.readFileSync(file); return { bytes,hash:hash(bytes),reference,type:path.extname(location.relative) };
    }
    function storyStatus(storageKey) { const selected=resolve(storageKey); if(selected.legacyAdapter) return adoptedLegacy(storageKey,selected).storyStatus(); if(selected.selection!=='sqlite') fail('candidate-authority-unavailable'); return connections.get(storageKey).repository.storyStatus(); }
    function exportStory(storageKey) { return serial(storageKey,()=>{
        const selected=resolve(storageKey);
        if(selected.legacyAdapter) {
            const captured=adoptedLegacy(storageKey,selected).archiveExport();
            return exportCanonicalStory({ generationRoot:connections.get(storageKey).generationRoot,source:captured.source,legacyBytes:captured.bytes,assertCurrent:captured.assertCurrent });
        }
        if(selected.selection!=='sqlite') fail('candidate-authority-unavailable');
        guardWrite(storageKey);
        const connection=connections.get(storageKey),snapshot=writeSnapshot(storageKey,selected),token=stateToken(storageKey),source={ owner:'sqlite.canonical',campaignId:token.campaignId,storage:{ ...token.storage },head:token.head,coreVersion:token.coreVersion,legacyVersion:token.stateVersion };
        return exportCanonicalStory({ generationRoot:connection.generationRoot,source,remainders:snapshot.remainders,page:options=>connection.repository.exportPage(options),assertCurrent:()=>{ guardWrite(storageKey); snapshot.assertResidualCurrent(); if(canonical(stateToken(storageKey))!==canonical(token)) fail('export-source-moved'); } });
    }); }
    function assertQuiescent(storageKey) { const selected=resolve(storageKey); if(selected.legacyAdapter) return adoptedLegacy(storageKey,selected).assertQuiescent(); if(selected.selection!=='sqlite') fail('candidate-authority-unavailable'); connections.get(storageKey).repository.assertQuiescent(); }
    function exportState(storageKey) { return serial(storageKey,()=>{
        const selected=resolve(storageKey);
        if(selected.selection!=='sqlite') fail('canonical-state-export-requires-sql-owner');
        guardWrite(storageKey);
        const connection=connections.get(storageKey),snapshot=writeSnapshot(storageKey,selected),token=stateToken(storageKey);
        const source={ campaignId:token.campaignId,storage:token.storage,head:token.head,coreVersion:token.coreVersion,coreOwner:'sqlite.canonical',residualOwner:'legacy.remainders',residualVersion:token.stateVersion };
        const projection=connection.repository.project(snapshot.remainders,{ messageOffset:0,messageLimit:Number.MAX_SAFE_INTEGER,includeIndex:true });
        return exportCanonicalState({ generationRoot:connection.generationRoot,source,projection,assertCurrent:()=>{
            guardWrite(storageKey); snapshot.assertResidualCurrent();
            if(canonical(stateToken(storageKey))!==canonical(token)) fail('export-source-moved');
        } });
    }); }
    function recallRepository(storageKey) { const selected=resolve(storageKey); if(selected.selection!=='sqlite') fail('candidate-authority-unavailable'); return connections.get(storageKey).repository.derivedRecall; }
    function claimDerivedRecall(storageKey,key) { return recallRepository(storageKey).claim(key); }
    function derivedRecallCurrent(storageKey,key,source) { return recallRepository(storageKey).current(key,source); }
    function recordDerivedRecall(storageKey,key,source,status) { return recallRepository(storageKey).record(key,source,status); }
    function shadowStatus(storageKey,source) {
        const connection=connections.get(storageKey),repository=connection.repository.shadow;
        const current=()=>hash(readRemainders(connection).bytes),status=repository.status(source,current);
        if(!status.remainderCurrent) { repository.failure('shadow-remainders-moved'); return repository.status(source,current); }
        return status;
    }
    function shadowSourceOptions(storageKey) {
        const options={ ...sourceOptions,dataRoot:root,campaign:storageKey },selected=resolve(storageKey);
        if(!selected.legacyAdapter) return options;
        const sourceOwner=legacySourceOwner(storageKey);
        return { ...options,sourceOwner,sourceFiles:adoptedLegacySourceFiles({ ...options,sourceOwner }) };
    }
    function observeShadow(storageKey,notificationKey='independent-source-check') {
        const selected=resolve(storageKey);
        if(!selected.adopted || selected.stage!=='shadow') return { applicable:false,ready:false };
        const repository=connections.get(storageKey).repository.shadow;
        try {
            const source=readShadowSource(shadowSourceOptions(storageKey));
            repository.observe(source,notificationKey);
            if(selected.gate!=='candidate') return { ...shadowStatus(storageKey,source),projection:{ processed:0,status:'paused-by-fence' } };
            try { guardWrite(storageKey); }
            catch(error) {
                if(['campaign-frozen','campaign-draining','stale-campaign-writer'].includes(error.code ?? error.message)) return { ...shadowStatus(storageKey,source),projection:{ processed:0,status:'paused-by-fence' } };
                throw error;
            }
            let processed=0,last={ status:'idle' };
            while(processed<8) {
                const connection=connections.get(storageKey),expected=connection.repository.status();
                const assertCurrent=()=>{
                    guardWrite(storageKey);
                    const inspected=catalog.inspect(storageKey),now=connection.repository.status();
                    const stat=fs.statSync(inspected.dbFile);
                    if(now.stage!=='shadow' || now.gate!=='candidate' || ['epoch','controlGeneration'].some(key=>now[key]!==expected[key]) || inspected.dbFile!==path.join(connection.generationRoot,'campaign.sqlite') || canonical({ device:stat.dev,inode:stat.ino,birthtime:stat.birthtimeMs })!==canonical(connection.fileIdentity) || ['campaignId','adoptionDigest','incarnation','generation','nonce'].some(key=>inspected.binding[key]!==connection.binding[key] || now.storage[key]!==connection.binding[key])) fail('stale-storage-currentness');
                };
                reconcileCanonicalEffects({ repository:connection.repository.effects,generationRoot:connection.generationRoot,assertCurrent });
                last=repository.projectNext({ remainderSnapshot:()=>{
                    const snapshot=readRemainders(connection);
                    return { remainders:snapshot.remainders,makeLegacyStep:after=>{
                        assertCurrent(); if(byteVersion(readExact(snapshot.file))!==byteVersion(snapshot.bytes)) fail('shadow-remainders-moved');
                        const bytes=Buffer.from(JSON.stringify(after)); return { target:'legacy/remainders.json',beforeVersion:byteVersion(snapshot.bytes),afterVersion:byteVersion(bytes),afterBase64:bytes.toString('base64') };
                    } };
                } });
                reconcileCanonicalEffects({ repository:connection.repository.effects,generationRoot:connection.generationRoot,assertCurrent });
                if(!['projected','already-projected'].includes(last.status)) break;
                processed++;
            }
            return { ...shadowStatus(storageKey,source),projection:{ processed,status:last.status,...(last.reason?{ reason:last.reason }:{}) } };
        }
        catch(error) {
            repository.failure('shadow-source-observation-failed');
            return { applicable:true,ready:false,error:'shadow-source-observation-failed',cause:error.code ?? 'source-unavailable' };
        }
    }
    function refreshShadow(storageKey,{ snapshot,baselineSnapshot,freezeToken }) { return serial(storageKey,()=>{
        const selected=resolve(storageKey); if(selected.stage!=='shadow') fail('shadow-refresh-owner-conflict');
        const fence=recoveryFence(storageKey,freezeToken),connection=connections.get(storageKey),initial=connection.repository.status(),entry=catalog.inspect(storageKey).binding;
        const source=readShadowSource(shadowSourceOptions(storageKey));
        connection.repository.shadow.observe(source,'explicit-sealed-refresh');
        const assertCurrent=()=>{
            if(recoveryFence(storageKey,freezeToken)!==fence || canonical(connection.repository.status())!==canonical(initial) || canonical(catalog.inspect(storageKey).binding)!==canonical(entry)) fail('shadow-refresh-fence-moved');
            const identity=fs.statSync(path.join(connection.generationRoot,'campaign.sqlite')); if(canonical({ device:identity.dev,inode:identity.ino,birthtime:identity.birthtimeMs })!==canonical(connection.fileIdentity)) fail('stale-storage-currentness');
            const now=readShadowSource(shadowSourceOptions(storageKey));
            if(now.fingerprint!==source.fingerprint || now.head!==source.head) fail('shadow-refresh-source-moved');
        };
        reconcileCanonicalEffects({ repository:connection.repository.effects,generationRoot:connection.generationRoot,assertCurrent });
        for(let count=0;count<=source.operationFacts.length;count++) {
            const result=connection.repository.shadow.projectFrozen({ assertCurrent,remainderSnapshot:()=>{
                const captured=readRemainders(connection);
                return { remainders:captured.remainders,makeLegacyStep:after=>{
                    assertCurrent(); if(byteVersion(readExact(captured.file))!==byteVersion(captured.bytes)) fail('shadow-remainders-moved');
                    const bytes=Buffer.from(JSON.stringify(after)); return { target:'legacy/remainders.json',beforeVersion:byteVersion(captured.bytes),afterVersion:byteVersion(bytes),afterBase64:bytes.toString('base64') };
                } };
            } });
            reconcileCanonicalEffects({ repository:connection.repository.effects,generationRoot:connection.generationRoot,assertCurrent });
            if(!['projected','already-projected'].includes(result.status)) break;
        }
        const captured=readRemainders(connection),result=connection.repository.shadow.refresh({ snapshot,baselineSnapshot,source,remainders:captured.remainders,assertCurrent,makeLegacyStep:after=>{
            assertCurrent(); if(byteVersion(readExact(captured.file))!==byteVersion(captured.bytes)) fail('shadow-remainders-moved');
            const bytes=Buffer.from(JSON.stringify(after)); return { target:'legacy/remainders.json',beforeVersion:byteVersion(captured.bytes),afterVersion:byteVersion(bytes),afterBase64:bytes.toString('base64') };
        } });
        reconcileCanonicalEffects({ repository:connection.repository.effects,generationRoot:connection.generationRoot,assertCurrent });
        return { ...result,comparison:verifyShadow(storageKey,{ snapshot,baselineSnapshot }) };
    }); }
    function verifyShadow(storageKey,{ snapshot,remainders,baselineSnapshot }) {
        const selected=resolve(storageKey); if(selected.stage!=='shadow') fail('shadow-observation-not-candidate');
        const source=readShadowSource(shadowSourceOptions(storageKey)),repository=connections.get(storageKey).repository.shadow;
        repository.observe(source,'independent-source-check');
        const captured=readRemainders(connections.get(storageKey));
        if(remainders && canonical(remainders)!==canonical(captured.remainders)) fail('shadow-remainders-mismatch');
        const result=repository.verify({ snapshot,remainders:captured.remainders,source,baselineSnapshot,remainderByteDigest:hash(captured.bytes) });
        const current=observeShadow(storageKey);
        return { ...result,...current };
    }
    function manageBackup(storageKey,action,timestamp,value) { return serial(storageKey,()=>{
        const selected=resolve(storageKey); if(!selected.adopted) fail('adopted-recovery-required');
        const binding=catalog.inspect(storageKey).binding;
        if(action==='list') return { backups:backups.list(binding) };
        if(action==='detail') return backups.detail(binding,timestamp);
        if(!['label','remove'].includes(action)) fail('unknown-backup-operation');
        const fence=admissionFence(storageKey),assertCurrent=()=>{
            if(admissionFence(storageKey)!==fence || canonical(catalog.inspect(storageKey).binding)!==canonical(binding)) fail('live-backup-generation-moved');
        };
        assertCurrent();
        return action==='label'?{ ok:true,meta:backups.label(binding,timestamp,value,assertCurrent) }:backups.remove(binding,timestamp,assertCurrent);
    }); }
    function backupCurrent(storageKey,options={}) { return serial(storageKey,async()=>{
        if(Object.keys(options).some(key=>!['label','trigger','isAuto'].includes(key)) || options.label!==undefined && (typeof options.label!=='string' || options.label.length>4000) || options.trigger!==undefined && (typeof options.trigger!=='string' || options.trigger.length>200) || options.isAuto!==undefined && typeof options.isAuto!=='boolean') fail('invalid-live-backup-request');
        const selected=resolve(storageKey); if(!selected.adopted || !['sqlite','retired','legacy'].includes(selected.stage)) fail('live-backup-owner-not-ready');
        if(selected.selection==='sqlite' && selected.gate!=='ready') fail('core-readiness-closed');
        const fence=admissionFence(storageKey),connection=connections.get(storageKey),entry=catalog.inspect(storageKey),initial=connection.repository.recovery.state(),snapshot=readRemainders(connection);
        connection.repository.recovery.assertReconciled();
        const closure=()=>collectLiveRecoveryMembers({ dataRoot:root,storageKey,generationRoot:connection.generationRoot,portable:entry.portable,catalogEntry:entry.binding,remainders:snapshot.remainders,recovery:connection.repository.recovery,assetRoots:sourceOptions.assetRoots });
        const collected=closure(),base=path.join(root,'backups/canonical',entry.binding.incarnation); fs.mkdirSync(base,{ recursive:true });
        let timestamp=Date.now(); const used=new Set(fs.readdirSync(base).map(name=>Number(name.split('-')[0]))); while(used.has(timestamp)) timestamp++;
        const artifactKey=timestamp+'-'+randomUUID(),destination=path.join(base,artifactKey);
        const metadata={ format:'canonical-manual-backup-v1',timestamp,label:options.label ?? '',trigger:options.trigger ?? 'manual',isAuto:options.isAuto ?? false,campaignId:entry.binding.campaignId,incarnation:entry.binding.incarnation };
        const result=await backupLiveGeneration({ repository:connection.repository.recovery,destination,members:[...collected.members,{ path:'backup-metadata.json',bytes:Buffer.from(canonical(metadata)) }],fence:{ closed:true,campaign:initial.campaign,generation:initial.storage.generation },assertFence:()=>{
            if(admissionFence(storageKey)!==fence || canonical(catalog.inspect(storageKey).binding)!==canonical(entry.binding) || canonical(connection.repository.recovery.state())!==canonical(initial) || closure().digest!==collected.digest) fail('live-backup-generation-moved');
        } });
        return { ...metadata,artifactKey,artifactDigest:result.artifactDigest,format:'phase4-campaign-backup-v1' };
    }); }
    function backupGeneration(storageKey,{ destination,freezeToken,deletionSources }) { return serial(storageKey,async()=>{
        const selected=resolve(storageKey); if(!selected.adopted) fail('adopted-recovery-required');
        const fenceDigest=recoveryFence(storageKey,freezeToken),connection=connections.get(storageKey),entry=catalog.inspect(storageKey),initial=connection.repository.recovery.state(),snapshot=readRemainders(connection);
        const closure=()=>collectLiveRecoveryMembers({ dataRoot:root,storageKey,generationRoot:connection.generationRoot,portable:entry.portable,catalogEntry:entry.binding,remainders:snapshot.remainders,recovery:connection.repository.recovery,assetRoots:sourceOptions.assetRoots,deletionSources });
        const collected=closure(),assertFence=()=>{
            const now=catalog.inspect(storageKey);
            if(recoveryFence(storageKey,freezeToken)!==fenceDigest || canonical(now.binding)!==canonical(entry.binding) || canonical(connection.repository.recovery.state())!==canonical(initial) || closure().digest!==collected.digest) fail('live-backup-generation-moved');
        };
        return backupLiveGeneration({ repository:connection.repository.recovery,destination,members:collected.members,fence:{ closed:true,campaign:initial.campaign,generation:initial.storage.generation },assertFence });
    }); }
    function archiveIndex(storageKey) {
        const selected=resolve(storageKey);
        if(selected.legacyAdapter) return adoptedLegacy(storageKey,selected).archiveIndex();
        if(selected.selection!=='sqlite') fail('candidate-authority-unavailable');
        const connection=connections.get(storageKey),{ remainders }=readRemainders(connection);
        return connection.repository.project(remainders,{ messageOffset:0,messageLimit:0,includeIndex:true })['archive.index'];
    }
    function readScenes(storageKey,ids) {
        const selected=resolve(storageKey);
        if(selected.legacyAdapter) return adoptedLegacy(storageKey,selected).readScenes(ids);
        if(selected.selection!=='sqlite') fail('candidate-authority-unavailable');
        const connection=connections.get(storageKey),{ remainders }=readRemainders(connection),presentation=remainders['archive.presentation'] ?? [];
        return connection.repository.readScenes(ids).map(row=>{
            const header=presentation.find(value=>value.compatibilityRef===row.sceneId); if(!header) fail('missing-scene-presentation');
            return { sceneId:row.sceneId,content:`## SCENE ${row.sceneId}\n${header.header}**[USER]**\n${row.user_text}\n\n**[GM]**\n${row.text}\n\n---`.trim() };
        });
    }
    function projection(storageKey,{ messageOffset=0,messageLimit=100 }={}) {
        const selected=resolve(storageKey);
        if (selected.selection!=='sqlite') fail('candidate-authority-unavailable');
        if (!Number.isSafeInteger(messageOffset) || messageOffset<0 || !Number.isSafeInteger(messageLimit) || messageLimit<1 || messageLimit>200) fail('invalid-page');
        const connection=connections.get(storageKey),{ remainders }=readRemainders(connection);
        return connection.repository.project(remainders,{ messageOffset,messageLimit });
    }
    function readRemainders(connection) {
        const directory=path.join(connection.generationRoot,'legacy'),file=path.join(directory,'remainders.json');
        if(!fs.existsSync(directory) || !fs.existsSync(file)) fail('missing-live-remainders');
        if(fs.lstatSync(directory).isSymbolicLink() || fs.lstatSync(file).isSymbolicLink()) fail('remainder-symlink-refused');
        const bytes=readExact(file),remainders=parseStrictJson(bytes); if(!remainders) fail('missing-live-remainders');
        return { file,bytes,remainders };
    }
    function writeSnapshot(storageKey,selected) {
        const connection=connections.get(storageKey),snapshot=readRemainders(connection);
        const assertResidualCurrent=()=>{
            const now=catalog.inspect(storageKey),stat=fs.statSync(now.dbFile);
            if(now.dbFile!==path.join(connection.generationRoot,'campaign.sqlite') || canonical({ device:stat.dev,inode:stat.ino,birthtime:stat.birthtimeMs })!==canonical(connection.fileIdentity) || ['campaignId','incarnation','generation','nonce'].some(key=>now.binding[key]!==selected.storage[key]) || byteVersion(readExact(snapshot.file))!==byteVersion(snapshot.bytes)) fail('stale-storage-currentness');
        };
        const makeLegacyStep=after=>{
            const afterBytes=Buffer.from(canonical(after));
            return { target:'legacy/remainders.json',beforeVersion:byteVersion(snapshot.bytes),afterVersion:byteVersion(afterBytes),afterBase64:afterBytes.toString('base64') };
        };
        return { connection,...snapshot,assertResidualCurrent,makeLegacyStep };
    }
    function stateToken(storageKey) {
        const selected=resolve(storageKey);
        if(selected.legacyAdapter) return adoptedLegacy(storageKey,selected).stateToken();
        if(selected.selection!=='sqlite') fail('candidate-authority-unavailable');
        const connection=connections.get(storageKey),{ bytes,remainders }=readRemainders(connection),{ campaignId,incarnation,generation,nonce }=selected.storage;
        return { format:'canonical-state-save-token-v1',campaignId,storage:{ incarnation,generation,nonce },...connection.repository.tokenInfo(),stateVersion:byteVersion(bytes),...(remainders['host.compatibility']?.inventory==='legacy-lines-v1' || connection.repository.inventoryProjection()?{ readOnlyProjections:['inventory'] }:{}) };
    }
    function hydrate(storageKey) {
        const selected=resolve(storageKey);
        if(selected.legacyAdapter) return { state:adoptedLegacy(storageKey,selected).readState() };
        if(selected.selection!=='sqlite') fail('candidate-authority-unavailable');
        const connection=connections.get(storageKey),{ remainders }=readRemainders(connection);
        return connection.repository.project(remainders,{ messageOffset:Math.max(0,remainders.state.messages.length-200),messageLimit:200 });
    }
    function inspectDrafts(storageKey) {
        const selected=resolve(storageKey);
        if(selected.legacyAdapter) return withCampaignConnection(storageKey,()=>adoptedLegacy(storageKey,selected).inspectDrafts());
        if(selected.selection!=='sqlite') fail('candidate-authority-unavailable');
        return { ...connections.get(storageKey).repository.inspectDrafts(),saveToken:stateToken(storageKey) };
    }
    function transitionDraft(storageKey,request,storage) {
        const selection=resolve(storageKey);
        if(selection.legacyAdapter) return withCampaignConnection(storageKey,()=>adoptedLegacy(storageKey,selection).transitionDraft(request,storage));
        return serial(storageKey,async()=>{
        const selected=resolve(storageKey); if(selected.selection!=='sqlite') fail('candidate-authority-unavailable');
        const connection=connections.get(storageKey),historical=connection.repository.replayDraft(request); if(historical) return historical;
        const { remainders,assertResidualCurrent,makeLegacyStep }=writeSnapshot(storageKey,selected),messageOrdinalOffset=Math.max(0,remainders.state.messages.length-200),saved=connection.repository.project(remainders,{ messageOffset:messageOrdinalOffset,messageLimit:200 }).state;
        const result=await connection.repository.transitionDraft(request,{ saved,storage,remainders,messageOrdinalOffset,makeLegacyStep,assertResidualCurrent });
        reconcileEffects(storageKey,connection);
        return { ...result,saveToken:stateToken(storageKey) };
    }); }
    function replayDraft(storageKey,request) {
        const selected=resolve(storageKey);
        if(selected.selection!=='sqlite') return null;
        const result=selected.adopted?connections.get(storageKey).repository.replayDraft(request):null;
        return result && selected.selection==='sqlite' && selected.gate==='ready'?{ ...result,saveToken:stateToken(storageKey) }:result;
    }
    function saveState(storageKey,request,token) { return serial(storageKey,()=>{
        const selected=resolve(storageKey);
        const historical=selected.adopted?connections.get(storageKey).repository.replayState(request):null;
        if(historical) return historical;
        if(selected.legacyAdapter) return adoptedLegacy(storageKey,selected).saveState(request,token);
        if(selected.selection!=='sqlite') fail('candidate-authority-unavailable');
        const connection=connections.get(storageKey);
        const expected=stateToken(storageKey); if(!token || canonical(token)!==canonical(expected)) fail('canonical-state-version-conflict');
        const snapshot=writeSnapshot(storageKey,selected),messages=snapshot.remainders.state.messages;
        if(!Array.isArray(request.state?.messages) || request.state.messages.length>200) fail('invalid-checked-message-window');
        const first=request.state.messages[0]?.id,found=messages.findIndex(row=>(row.compatibilityRef ?? row.id)===first),messageOrdinalOffset=Math.max(0,found);
        if(messageOrdinalOffset<Math.max(0,messages.length-200)) fail('stale-checked-message-window');
        const previous=connection.repository.project(snapshot.remainders,{ messageOffset:messageOrdinalOffset,messageLimit:200 }).state;
        const result=connection.repository.saveState(request,{ previous,messageOrdinalOffset,remainders:snapshot.remainders,storage:{ campaignId:expected.campaignId,...expected.storage },expectedVersion:expected.coreVersion,makeLegacyStep:snapshot.makeLegacyStep,assertResidualCurrent:snapshot.assertResidualCurrent });
        reconcileEffects(storageKey,connection);
        return { ...result,saveToken:stateToken(storageKey) };
    }); }
    function readFamily(storageKey,family) {
        assertFamily(family);
        const selected=resolve(storageKey);
        if(selected.legacyAdapter) return adoptedLegacy(storageKey,selected).readFamily(family);
        if(selected.selection!=='sqlite') fail('candidate-authority-unavailable');
        const connection=connections.get(storageKey),{ remainders }=readRemainders(connection);
        if(['npcs','locations','mod-enemies-instances'].includes(family)) return connection.repository.project(remainders,{ messageOffset:0,messageLimit:0 })[family] ?? [];
        if(family==='metadata') return { ...structuredClone(remainders.metadata ?? {}),id:storageKey };
        return structuredClone(remainders[family] ?? null);
    }
    function saveCollectionSync(storageKey,request,token) {
        assertFamily(request?.family);
        const selected=resolve(storageKey);
        const historical=selected.adopted?connections.get(storageKey).repository.replayCollection(request):null;
        if(historical) return historical;
        if(selected.legacyAdapter) return adoptedLegacy(storageKey,selected).saveCollection(request,token);
        if(selected.selection!=='sqlite') fail('candidate-authority-unavailable');
        const connection=connections.get(storageKey);
        if(request.family==='metadata' && request.value?.id!==storageKey) fail('storage-rename-requires-lifecycle');
        const expected=stateToken(storageKey); if(!token || canonical(token)!==canonical(expected)) fail('canonical-state-version-conflict');
        const snapshot=writeSnapshot(storageKey,selected),previous=connection.repository.project(snapshot.remainders,{ messageOffset:0,messageLimit:0 });
        const result=connection.repository.saveCollection(request,{ previous,remainders:snapshot.remainders,storage:{ campaignId:expected.campaignId,...expected.storage },expectedVersion:expected.coreVersion,makeLegacyStep:snapshot.makeLegacyStep,assertResidualCurrent:snapshot.assertResidualCurrent });
        reconcileEffects(storageKey,connection);
        return { ...result,saveToken:stateToken(storageKey) };
    }
    function saveCollection(storageKey,request,token) { return serial(storageKey,()=>saveCollectionSync(storageKey,request,token)); }
    function editArchive(storageKey,request,token) { return serial(storageKey,()=>{
        const selected=resolve(storageKey); if(selected.selection!=='sqlite') fail('candidate-authority-unavailable');
        const connection=connections.get(storageKey),historical=connection.repository.replayArchive(request); if(historical) return historical;
        const expected=stateToken(storageKey); if(!token || canonical(token)!==canonical(expected)) fail('canonical-state-version-conflict');
        connection.repository.assertOrdinaryWrite();
        const snapshot=writeSnapshot(storageKey,selected),result=connection.repository.editArchive(request,{ storage:{ campaignId:expected.campaignId,...expected.storage },expectedVersion:expected.coreVersion,assertResidualCurrent:snapshot.assertResidualCurrent,remainders:snapshot.remainders,makeLegacyStep:snapshot.makeLegacyStep });
        reconcileEffects(storageKey,connection);
        return { ...result,saveToken:stateToken(storageKey) };
    }); }
    function readControl(storageKey,alias) { const selected=resolve(storageKey); if(selected.selection!=='sqlite') fail('candidate-authority-unavailable'); return { ...connections.get(storageKey).repository.readControl(alias),source:{ owner:'sqlite.identity',head:stateToken(storageKey).head,generation:selected.storage.generation } }; }
    function removeArchive(storageKey) {
        const selected=resolve(storageKey);
        if(selected.adopted) fail('canonical-history-deletion-retired');
        fail('candidate-authority-unavailable');
    }
    function renameArchive(storageKey,request,token) { return serial(storageKey,()=>{
        const selected=resolve(storageKey),connection=connections.get(storageKey),historical=selected.adopted?connection.repository.replayArchiveRename(request):null;
        if(historical) return historical;
        if(selected.selection!=='sqlite') fail('candidate-authority-unavailable');
        const expected=stateToken(storageKey); if(!token || canonical(token)!==canonical(expected)) fail('canonical-state-version-conflict');
        connection.repository.assertOrdinaryWrite();
        const snapshot=writeSnapshot(storageKey,selected),result=connection.repository.renameArchive(request,{ storage:{ campaignId:expected.campaignId,...expected.storage },expectedVersion:expected.coreVersion,assertResidualCurrent:snapshot.assertResidualCurrent,remainders:snapshot.remainders,makeLegacyStep:snapshot.makeLegacyStep });
        reconcileEffects(storageKey,connection);
        return { ...result,saveToken:stateToken(storageKey) };
    }); }
    function readNarrator(storageKey) {
        const selected=resolve(storageKey);
        if(selected.adopted && selected.selection!=='sqlite') return connections.get(storageKey).repository.suspendedNarrator();
        if(selected.selection!=='sqlite') return { available:false,reason:'canonical-adoption-required',defaultPolicy:'empty-additive',source:{ owner:'legacy-runtime' } };
        return connections.get(storageKey).repository.readNarrator();
    }
    function narratorRecords(storageKey,options) {
        const selected=resolve(storageKey); if(selected.selection!=='sqlite') fail('narrator-canonical-required');
        if(!options || options.generation!==selected.storage.generation || options.nonce!==selected.storage.nonce || !Number.isSafeInteger(options.scopeVersion)) fail('stale-storage-currentness');
        const { generation:_generation,nonce:_nonce,...page }=options;
        return connections.get(storageKey).repository.narratorRecords(page);
    }
    function commandNarrator(storageKey,request,storage) { return serial(storageKey,()=>{
        const selected=resolve(storageKey),connection=connections.get(storageKey);
        const historical=selected.adopted?connection.repository.replayNarrator(request):null; if(historical) return historical;
        if(selected.selection!=='sqlite') fail('narrator-canonical-required');
        connection.repository.assertOrdinaryWrite();
        return connection.repository.commandNarrator(request,storage);
    }); }
    function setControl(storageKey,request,token) { return serial(storageKey,()=>{
        const selected=resolve(storageKey),connection=connections.get(storageKey);
        const historical=selected.adopted?connection.repository.replayControl(request):null; if(historical) return historical;
        if(selected.selection!=='sqlite') fail('candidate-authority-unavailable');
        const expected=stateToken(storageKey); if(!token || canonical(token)!==canonical(expected)) fail('canonical-state-version-conflict');
        connection.repository.assertOrdinaryWrite();
        const snapshot=writeSnapshot(storageKey,selected),result=connection.repository.setControl(request,{ storage:{ campaignId:expected.campaignId,...expected.storage },expectedVersion:expected.coreVersion,assertResidualCurrent:snapshot.assertResidualCurrent });
        return { ...result,saveToken:stateToken(storageKey) };
    }); }
    function assertCheckedLegacyWrite(storageKey,token) {
        guardWrite(storageKey);
        const expected=stateToken(storageKey);
        if(!token || canonical(token)!==canonical(expected)) fail('canonical-state-version-conflict');
        const selected=resolve(storageKey);
        if(selected.legacyAdapter) adoptedLegacy(storageKey,selected).assertOrdinaryWrite();
        else connections.get(storageKey).repository.assertOrdinaryWrite();
    }
    function openAcceptance(storageKey,{ targetRegistry,lookup={} }) {
        const selected=resolve(storageKey);
        if(selected.legacyAdapter) {
            const historical=connections.get(storageKey).repository.displacedLegacyAcceptance({ targetRegistry,lookup });
            if(historical) return historical;
            if(!['ready','candidate'].includes(selected.gate)) {
                const connection=connections.get(storageKey);
                return connection.repository.legacyReplayAcceptance({ directory:path.join(connection.generationRoot,'legacy-owner'),storageId:storageKey,targetRegistry,lookup });
            }
            return adoptedLegacy(storageKey,selected).openAcceptance({ targetRegistry,lookup });
        }
        if(selected.selection!=='sqlite') fail('candidate-authority-unavailable');
        const connection=connections.get(storageKey),store=connection.repository.acceptanceStorage,{ campaignId,incarnation,generation,nonce }=selected.storage,storage={ campaignId,incarnation,generation,nonce };
        const familyFor=target=>({ index:'archive.index',chapters:'archive.chapters',relationshipNpcToMc:'relationship-memory.npc-to-mc',relationshipNpcToNpc:'relationship-memory.npc-to-npc',lore:'lore' })[target] ?? targetRegistry[target]?.replace(/^\./,'').replace(/\.json$/,'') ?? fail('unknown-canonical-read-target');
        const snapshot=()=>{
            const captured=writeSnapshot(storageKey,selected),messageOrdinalOffset=Math.max(0,captured.remainders.state.messages.length-200),view=connection.repository.project(captured.remainders,{ messageOffset:messageOrdinalOffset,messageLimit:200,includeIndex:true,indexLimit:100 }),sqlVersion=connection.repository.tokenInfo();
            return { ...captured,view,sqlVersion,messageOrdinalOffset };
        };
        function read(target,fallback=null) {
            if(target==='drafts') return connection.repository.inspectDrafts().document;
            return snapshot().view[familyFor(target)] ?? fallback;
        }
        function readTargetBytes(target) {
            if(target==='archive') return Buffer.from(canonical({ format:'canonical-head-source-v1',generation,head:connection.repository.tokenInfo().head }));
            const value=read(target); return value===null?null:Buffer.from(canonical(value));
        }
        let latest=store.load(lookup);
        const journal={
            load:()=>{ latest=store.load(lookup); return latest; },
            begin:request=>store.begin(request,storage),
            prepareGroup:(key,plans,versions,frozen)=>{
                const captured=snapshot(),command=store.load({ logicalKey:key }).commands.find(row=>row.logicalKey===key) ?? fail('missing-acceptance-intent');
                const assertCurrent=()=>{
                    captured.assertResidualCurrent();
                    if(canonical(connection.repository.tokenInfo())!==canonical(captured.sqlVersion)) fail('prepared-source-version-conflict');
                    for(const [name,version] of Object.entries(versions)) if(byteVersion(readTargetBytes(name))!==version) fail('prepared-source-version-conflict');
                };
                store.prepareGroup(key,{ plans,frozen,previous:captured.view,remainders:captured.remainders,messageOrdinalOffset:captured.messageOrdinalOffset,targetRegistry,candidate:command.frozen.candidate,makeLegacyStep:captured.makeLegacyStep,assertCurrent });
                latest=store.load({ logicalKey:key });
            },
            apply:(key,step)=>{
                // Every step remains prepared until complete performs the one SQL decision.
                const group=latest.commands.find(row=>row.logicalKey===key)?.effectGroup;
                if(!group?.stepIds.includes(step)) fail('missing-durable-prepared-effect-group');
                return { status:'staged-for-core-transaction' };
            },
            complete:key=>{
                const outcome=store.complete(key);
                reconcileEffects(storageKey,connection);
                return outcome;
            },
            acknowledge:(key,head)=>store.acknowledge(key,head),recordPreparation:(key,value)=>store.recordPreparation(key,value),
            assertPublication:key=>{
                const proof=store.publicationProof(key);
                for(const target of proof.targets) {
                    if(!/^legacy\/[a-zA-Z0-9_.-]+\.json$/.test(target.target)) fail('invalid-effect-target');
                    if(byteVersion(readExact(path.join(connection.generationRoot,target.target)))!==target.afterVersion) fail('publication-target-conflict');
                }
            },
        };
        return { native:true,journal,document:latest,instance:campaignId,targetRegistry,storage:{ token:storage },read,readTargetBytes,coreControl:()=>connection.repository.controlSnapshot(),prepareIntent:build=>store.prepareIntent(build),createCommand:candidate=>store.createCommand(candidate),loadDrafts:()=>({ status:'loaded',document:connection.repository.inspectDrafts().document }),assertReady:()=>{ const current=resolve(storageKey); if(current.selection!=='sqlite' || current.gate!=='ready') fail('core-readiness-closed'); } };
    }
    function adoptedLegacy(storageKey,selected=resolve(storageKey)) {
        if(!selected.legacyAdapter) fail('adopted-legacy-owner-required');
        if(!['ready','candidate'].includes(selected.gate)) fail('core-readiness-closed');
        const connection=connections.get(storageKey),binding=canonical(selected.storage);
        return connection.repository.adoptedLegacy({ directory:path.join(connection.generationRoot,'legacy-owner'),storageId:storageKey,assertCurrent:()=>{
            const current=resolve(storageKey);
            if(!current.legacyAdapter || canonical(current.storage)!==binding || connections.get(storageKey)!==connection) fail('stale-storage-currentness');
        } });
    }
    function legacySourceOwner(storageKey) {
        const selected=resolve(storageKey); if(!selected.legacyAdapter) fail('adopted-legacy-owner-required');
        const entry=catalog.inspect(storageKey);
        return { format:'adopted-legacy-source-owner-v1',storageKey,rootKey:entry.binding.rootKey,binding:selected.storage };
    }
    function campaignMetadata() {
        return (catalog.read()?.entries ?? []).filter(entry=>entry.campaignId && !['deleted','quarantined'].includes(entry.phase)).flatMap(entry=>{
            try {
                const selected=resolve(entry.storageKey);
                if(selected.selection!=='sqlite' && !selected.legacyAdapter) return [{ id:entry.storageKey,canonicalStorage:selected.storage,legacyMetadata:true }];
                return [{ ...readFamily(entry.storageKey,'metadata'),id:entry.storageKey,canonicalStorage:selected.storage }];
            } catch(error) {
                return [{ id:entry.storageKey,name:entry.storageKey,recoveryOnly:true,recoveryCode:error.code ?? error.message }];
            }
        });
    }
    function dispatch(storageKey,{ legacy,sqlite }) {
        const selected=resolve(storageKey);
        if (selected.selection==='sqlite' && selected.gate!=='ready' || selected.adopted && ['frozen','recovery'].includes(selected.gate)) fail('core-readiness-closed');
        return (selected.selection==='sqlite'?sqlite:legacy)(selected);
    }
    function assertLegacyCoreAccess(storageKey) {
        const selected=resolve(storageKey);
        if(selected.adopted && ['frozen','recovery'].includes(selected.gate)) fail('core-readiness-closed');
        if (selected.selection==='sqlite' || selected.legacyAdapter) fail('legacy-core-access-retired');
    }
    function close() { if([...connections.values()].some(value=>value.pins)) fail('campaign-connection-in-use'); for (const value of connections.values()) value.repository.close(); connections.clear(); }
    function closeCampaign(storageKey) { const connection=connections.get(storageKey); if(connection?.pins) fail('campaign-connection-in-use'); connection?.repository.close(); connections.delete(storageKey); }
    function shutdown() { for(const value of connections.values()) value.repository.close(); connections.clear(); }
    const isLegacyListingLocator=id=>{ const document=catalog.read(),entry=document?.entries.find(row=>row.storageKey===id); return entry?!entry.campaignId && entry.phase==='legacy-known':!document?.entries.some(row=>row.campaignId); };
    return Object.freeze({ readNarrator,narratorRecords,commandNarrator,resolve,campaignMetadata,isLegacyListingLocator,legacySourceOwner,withCampaignConnection,connectionStatus:()=>({ limit:maxConnections,open:connections.size,pinned:[...connections.values()].reduce((sum,value)=>sum+value.pins,0) }),observeShadow,refreshShadow,verifyShadow,manageBackup,backupCurrent,backupGeneration,exportStory,exportState,assertQuiescent,readControl,setControl,removeArchive,renameArchive,claimDerivedRecall,derivedRecallCurrent,recordDerivedRecall,readAsset,readStory,storyStatus,archiveIndex,readScenes,editArchive,projection,hydrate,stateToken,saveState,readFamily,saveCollection,saveCollectionSync,assertCheckedLegacyWrite,openAcceptance,inspectDrafts,transitionDraft,replayDraft,dispatch,assertLegacyCoreAccess,closeCampaign,close,shutdown });
}
