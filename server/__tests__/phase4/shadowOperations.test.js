import { AdoptedLegacyJournalRepository } from '../../repositories/live/AdoptedLegacyJournalRepository.js';
import { AuthorityRepository } from '../../repositories/live/AuthorityRepository.js';
import { createCampaignFreeze } from '../../services/canonicalAuthority/campaignFreeze.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach,it,expect } from 'vitest';
import { readyLifecycle } from '../fixtures/lifecycleCampaign.js';
import { createAcceptanceCoordinator } from '../../services/acceptanceCoordinator.js';
import { captureSnapshot } from '../../services/campaignMigration/snapshot.js';
import { readShadowSource } from '../../services/canonicalAdoption/shadowSource.js';
import { importCanonicalSnapshot } from '../../services/canonicalAdoption/import.js';
import { openLiveCampaignDb,liveTransaction } from '../../db/liveCampaignDb.js';
import { ShadowIdentityBindingRepository } from '../../repositories/live/ShadowIdentityBindingRepository.js';
import { CoreSplitRepository } from '../../repositories/live/CoreSplitRepository.js';
import { hash,digest } from '../../repositories/live/value.js';
import { byteVersion } from '../../lib/durablePublication.js';
import { LiveProjectionRepository } from '../../repositories/live/LiveProjectionRepository.js';
import { AcceptanceRepository } from '../../repositories/live/AcceptanceRepository.js';
import { acceptanceCandidate } from '@narrative/engine/contracts/draftLifecycle';
import { CampaignRepository } from '../../repositories/live/CampaignRepository.js';
import { ShadowRepository } from '../../repositories/live/ShadowRepository.js';
import { maintainLegacyArchive } from '../../services/legacyArchiveMaintenance.js';
import { createStorageCatalog } from '../../services/canonicalAdoption/storageCatalog.js';
import { createAuthorityRouter } from '../../services/canonicalAuthority/router.js';
import { registerCoreAuthority } from '../../lib/coreAuthorityBoundary.js';
import { captureLegacyShadowOperations } from '../../routes/canonicalShadow.js';
import express from 'express';
import request from 'supertest';

const roots=[],handles=[],cleanup=[];
afterEach(()=>{
    for(const close of cleanup.splice(0).reverse()) close();
    for(const db of handles.splice(0)) if(db.open) db.close();
    for(const root of roots.splice(0)) {
        if(path.dirname(root)!==os.tmpdir() || !path.basename(root).startsWith('phase4-shadow-operations-')) throw new Error('unsafe-shadow-test-cleanup');
        fs.rmSync(root,{ recursive:true,force:true });
    }
});
async function fixture({ maintained=false,health=false,inventory=false }={}) {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'phase4-shadow-operations-')); roots.push(root);
    const dataRoot=path.join(root,'data'),directory=path.join(dataRoot,'campaigns'),legacy=await readyLifecycle(directory),options={ dataRoot,campaign:'source' };
    if(health) { const state=JSON.parse(legacy.read('.state.json')); state.context={ playerCharacter:{ id:'pc',name:'Player',aliases:[],isPC:true },characterProfileData:{ hp:{ current:10,max:10,note:'presentation' } } }; legacy.write('.state.json',state); }
    if(inventory) { const state=JSON.parse(legacy.read('.state.json')); state.context.inventoryItems=[{ id:'initial-item',name:'Coin',qty:2,notes:'keep' }]; legacy.write('.state.json',state); }
    const coordinator=createAcceptanceCoordinator({ directory,authorityDirectory:path.join(dataRoot,'authority') }),ticket=await coordinator.preflight('source',legacy.candidate,legacy.view.saveToken.storageToken),accepted=await coordinator.commit('source',{ ticketId:ticket.ticketId,command:ticket.command,bundle:{ groups:['stakes','prologue','pressure','location','agency','repression','bookkeeping','travel','compute'],contextPatch:{ worldDay:2 } } });
    const before=readShadowSource(options);
    await coordinator.acknowledge('source',accepted.logicalKey,accepted.outcome.head);
    if(maintained) maintainLegacyArchive(legacy.directory,'source',[{ target:'archive',after:Buffer.from(legacy.read('.archive.md').toString('utf8').replace('Selected Story.','Imported maintained Story.')) }]);
    const source=readShadowSource(options),artifactRoot=path.join(root,'snapshots'); captureSnapshot({ ...options,artifactRoot,artifactKey:'source' });
    const snapshot=path.join(artifactRoot,'source/snapshot'),file=path.join(root,'shadow.sqlite'),db=openLiveCampaignDb({ file,mode:'create-candidate' }); handles.push(db);
    const imported=importCanonicalSnapshot({ db,snapshot,incarnation:'incarnation' }),binding=new CampaignRepository(db).binding();
    return { root,dataRoot,directory,legacy,options,before,source,snapshot,file,db,imported,binding,repository:new ShadowRepository(db,imported.campaign) };
}
async function nextAcceptance(f,contextPatch={},effects={}) {
    const state=JSON.parse(f.legacy.read('.state.json'));
    const ordinal=state.messages.length/2,suffix=ordinal===1?'':'-'+ordinal,user='user-next'+suffix,assistant='assistant-next'+suffix,transitionId=value=>'00000000-0000-4000-8000-'+String(ordinal*2+value).padStart(12,'0');
    state.messages.push({ id:user,role:'user',content:'Go north.',timestamp:3 },{ id:assistant,role:'assistant',content:'A second exact Story.',timestamp:4 });
    f.legacy.write('.state.json',state);
    const begun=await f.legacy.service.transition('source',{ transitionId:transitionId(1),action:'begin',kind:'initial',profileId:'current',sourceMessageId:user,assistantMessageId:assistant,archivedUserText:'Go north.' });
    const finished=await f.legacy.service.transition('source',{ transitionId:transitionId(2),action:'finish',setId:begun.document.activeSetId,attemptId:begun.attempt.id,status:'completed',text:'A second exact Story.',expectedVersion:begun.version });
    const coordinator=createAcceptanceCoordinator({ directory:f.directory,authorityDirectory:path.join(f.dataRoot,'authority') }),candidate=acceptanceCandidate(finished.document.sets.at(-1),'A second exact Story.');
    const ticket=await coordinator.preflight('source',candidate,finished.saveToken.storageToken),accepted=await coordinator.commit('source',{ ticketId:ticket.ticketId,command:ticket.command,bundle:{ groups:['stakes','prologue','pressure','location','agency','repression','bookkeeping','travel','compute'],contextPatch:{ worldDay:3,...contextPatch },...effects } });
    await coordinator.acknowledge('source',accepted.logicalKey,accepted.outcome.head);
    return readShadowSource(f.options);
}
function projectionOptions(f) {
    return { remainders:f.imported.remainders,makeLegacyStep:after=>{ const encoded=Buffer.from(JSON.stringify(after)); return { target:'legacy/remainders.json',beforeVersion:byteVersion(Buffer.from(JSON.stringify(f.imported.remainders))),afterVersion:byteVersion(encoded),afterBase64:encoded.toString('base64') }; } };
}
function mountShadow(f,authorityOptions={}) {
    const catalog=createStorageCatalog(f.dataRoot);
    catalog.replace(0,()=>[{ storageKey:'source',rootKey:'shadow-root',phase:'adopting',...f.binding }]);
    const generation=path.join(f.dataRoot,'live-campaigns/shadow-root/generations',f.binding.generation); fs.mkdirSync(path.join(generation,'legacy'),{ recursive:true });
    fs.mkdirSync(path.join(generation,'evidence')); fs.cpSync(f.snapshot,path.join(generation,'evidence/initial'),{ recursive:true });
    f.db.close(); const file=path.join(generation,'campaign.sqlite'); fs.renameSync(f.file,file);
    const remainderFile=path.join(generation,'legacy/remainders.json'); fs.writeFileSync(remainderFile,JSON.stringify(f.imported.remainders));
    fs.writeFileSync(path.join(f.dataRoot,'live-campaigns/shadow-root/campaign.json'),JSON.stringify({ format:'live-campaign-v1',...f.binding }));
    catalog.replace(catalog.read().version,entries=>entries.map(row=>({ ...row,phase:'ready' })));
    const authority=createAuthorityRouter({ dataRoot:f.dataRoot,...authorityOptions }); cleanup.push(()=>authority.close()); cleanup.push(registerCoreAuthority(f.directory,authority));
    return { authority,file,remainderFile };
}
function completeProjectionRemainder(f) {
    const effects=new AcceptanceRepository(f.db,f.imported.campaign),steps=effects.pendingEffects();
    const after=JSON.parse(Buffer.from(JSON.parse(steps.at(-1).operations).afterBase64,'base64'));
    for(const step of steps) effects.markEffect(step,'applied');
    return after;
}
it('requires typed reimport for an unrecorded core source change even if SQL was changed to the same value',async()=>{
    const f=await fixture({ health:true }); f.repository.observe(f.source,'initial'); f.repository.verify({ snapshot:f.snapshot,remainders:f.imported.remainders,source:f.source });
    const state=JSON.parse(f.legacy.read('.state.json')); state.context.characterProfileData.hp.current=9; f.legacy.write('.state.json',state);
    f.db.prepare('UPDATE health_resources SET current=9').run();
    const source=readShadowSource(f.options); f.repository.observe(source,'unrecorded-save'); captureSnapshot({ ...f.options,artifactRoot:path.join(f.root,'snapshots'),artifactKey:'unrecorded' });
    const result=f.repository.verify({ snapshot:path.join(f.root,'snapshots/unrecorded/snapshot'),baselineSnapshot:f.snapshot,remainders:f.imported.remainders,source });
    expect(result.ready).toBe(false); expect(result.verification.findings.map(row=>row.code)).toContain('shadow-unrecorded-core-source-change');
});
it('requires a fresh remainder comparison for an older proof lacking a bound remainder digest',async()=>{
    const f=await fixture(); f.repository.observe(f.source,'initial'); f.repository.verify({ snapshot:f.snapshot,remainders:f.imported.remainders,source:f.source });
    const proof=f.db.prepare('SELECT * FROM shadow_verifications ORDER BY ordinal DESC LIMIT 1').get();
    f.db.prepare('INSERT INTO shadow_verifications(campaign,observation,core_digest,proof_digest,remainder_digest) VALUES (?,?,?,?,NULL)').run(f.imported.campaign,proof.observation,proof.core_digest,proof.proof_digest);
    const currentRemainderDigest=()=>digest(f.imported.remainders);
    expect(f.repository.status(f.source,{ currentRemainderDigest })).toMatchObject({ ready:false,remainderCurrent:false });
    expect(f.repository.verify({ snapshot:f.snapshot,remainders:f.imported.remainders,source:f.source }).ready).toBe(true);
    expect(f.repository.status(f.source,{ currentRemainderDigest }).ready).toBe(true);
});
it('reconciles creation of a PC and transfer from the explicit campaign inventory holder in the same recorded decision',async()=>{
    const f=await fixture({ inventory:true }); f.repository.observe(f.source,'initial'); f.repository.verify({ snapshot:f.snapshot,remainders:f.imported.remainders,source:f.source });
    const source=await nextAcceptance(f,{ playerCharacter:{ id:'pc',name:'Player',isPC:true,condition:'healthy' },characterProfileData:{ hp:{ current:10,max:10 } },inventoryItems:[{ id:'initial-item',name:'Coin',qty:1,notes:'keep' }] });
    f.repository.observe(source,'create-player'); expect(f.repository.projectNext(projectionOptions(f)).status).toBe('projected'); const remainders=completeProjectionRemainder(f);
    captureSnapshot({ ...f.options,artifactRoot:path.join(f.root,'snapshots'),artifactKey:'create-player' });
    const proof=f.repository.verify({ snapshot:path.join(f.root,'snapshots/create-player/snapshot'),baselineSnapshot:f.snapshot,remainders,source });
    expect(proof.verification.findings).toEqual([]); expect(proof.ready).toBe(true);
    expect(f.db.prepare('SELECT holder_kind,version,end_commit IS NOT NULL AS ended FROM item_ownership ORDER BY version').all()).toEqual([{ holder_kind:'campaign-container',version:1,ended:1 },{ holder_kind:'entity',version:2,ended:0 }]);
    expect(f.db.prepare('SELECT version FROM items').get().version).toBe(3); expect(f.db.prepare('SELECT sum(first_write) n FROM domain_authority').get().n).toBe(0);
});
it('reconciles the first structured item in a campaign without a PC using an explicit source-bound collection holder',async()=>{
    const f=await fixture(); f.repository.observe(f.source,'initial'); f.repository.verify({ snapshot:f.snapshot,remainders:f.imported.remainders,source:f.source });
    const source=await nextAcceptance(f,{ inventoryItems:[{ id:'first-item',name:'Coin',qty:1,notes:'keep' }] });
    f.repository.observe(source,'first-item'); expect(f.repository.projectNext(projectionOptions(f)).status).toBe('projected'); const remainders=completeProjectionRemainder(f);
    captureSnapshot({ ...f.options,artifactRoot:path.join(f.root,'snapshots'),artifactKey:'first-item' });
    const proof=f.repository.verify({ snapshot:path.join(f.root,'snapshots/first-item/snapshot'),baselineSnapshot:f.snapshot,remainders,source });
    expect(proof.verification.findings).toEqual([]); expect(proof.ready).toBe(true);
    expect(f.db.prepare("SELECT e.kind,c.controller FROM item_ownership o JOIN entities e ON e.campaign=o.campaign AND e.id=o.holder JOIN entity_control c ON c.campaign=e.campaign AND c.entity=e.id WHERE o.end_commit IS NULL").get()).toEqual({ kind:'container',controller:'none' });
    expect(f.db.prepare('SELECT source_locator FROM shadow_collection_holders').get().source_locator).toBe('$/context/inventoryItems:collection-holder');
    expect(()=>f.db.prepare('DELETE FROM shadow_collection_holders').run()).toThrow('immutable-shadow-collection-holder');
    f.db.close(); const reopened=openLiveCampaignDb({ file:f.file,mode:'open-live',binding:f.binding }); handles.push(reopened);
    expect(new ShadowRepository(reopened,f.imported.campaign).status(source).ready).toBe(true);
});
it('independently reconciles a newly sealed source after exact acceptance and health projection while retaining the original ledger',async()=>{
    const f=await fixture({ health:true }); f.repository.observe(f.source,'initial'); f.repository.verify({ snapshot:f.snapshot,remainders:f.imported.remainders,source:f.source });
    const source=await nextAcceptance(f,{ characterProfileData:{ hp:{ current:8,max:10,note:'presentation' } } }); f.repository.observe(source,'next-acceptance');
    expect(f.repository.projectNext(projectionOptions(f)).status).toBe('projected'); const remainders=completeProjectionRemainder(f);
    const ledger=f.db.prepare('SELECT * FROM identity_adoptions').all(),adoption=f.db.prepare('SELECT adoption_digest FROM campaigns').get();
    captureSnapshot({ ...f.options,artifactRoot:path.join(f.root,'snapshots'),artifactKey:'current' }); const snapshot=path.join(f.root,'snapshots/current/snapshot');
    const result=f.repository.verify({ snapshot,remainders,source,baselineSnapshot:f.snapshot });
    expect(result.verification.findings).toEqual([]); expect(result.ready).toBe(true);
    for(const [mutation,code] of [
        ["UPDATE health_resources SET current=7",'pc-health-mismatch'],
        ["UPDATE health_resources SET version=version+1",'shadow-row-version-coverage-mismatch:health-conditions'],
        ["UPDATE entity_control SET version=version+1",'shadow-control-version-mismatch'],
        ["UPDATE change_set_records SET resulting_version='forged-version' WHERE domain='health-conditions'",'change-record-coverage-mismatch'],
        ["UPDATE provenance SET writer='forged-projection-writer' WHERE writer='host.shadow-acceptance'",'import-provenance-mismatch'],
        ["UPDATE campaign_storage SET state_version=state_version+1",'shadow-storage-version-mismatch'],
        ["UPDATE canonical_head SET version=version+1",'canonical-head-version-mismatch'],
        ["UPDATE adoption_sources SET hash='forged-source-hash'",'source-manifest-mismatch'],
    ]) {
        f.db.exec('SAVEPOINT comparison_negative');
        try { f.db.prepare(mutation).run(); const rejected=f.repository.verify({ snapshot,remainders,source,baselineSnapshot:f.snapshot }); expect(rejected.ready,mutation).toBe(false); expect(rejected.verification.findings.map(row=>row.code),mutation).toContain(code); }
        finally { f.db.exec('ROLLBACK TO comparison_negative'); f.db.exec('RELEASE comparison_negative'); }
    }
    expect(f.repository.status(source).ready).toBe(true);
    expect(()=>f.repository.verify({ snapshot,remainders,source,baselineSnapshot:snapshot })).toThrow('shadow-comparison-baseline-mismatch');
    expect(f.db.prepare('SELECT * FROM identity_adoptions').all()).toEqual(ledger); expect(f.db.prepare('SELECT adoption_digest FROM campaigns').get()).toEqual(adoption);
    f.db.close(); const reopened=openLiveCampaignDb({ file:f.file,mode:'open-live',binding:f.binding }); handles.push(reopened);
    expect(new ShadowRepository(reopened,f.imported.campaign).status(source).ready).toBe(true);
    expect(reopened.prepare('SELECT sum(first_write) n FROM domain_authority').get().n).toBe(0);
});
it('retains typed lifecycle witnesses bound to observed source versions and rejects forged witnesses atomically',async()=>{
    const f=await fixture(),source=await nextAcceptance(f),operation=source.operationFacts.at(-1);
    expect(operation.witness.set.state).toBe('accepted'); expect(operation.record.acknowledged).toBe(true); expect(operation.witness.messages.map(row=>row.ordinal)).toEqual([2,3]);
    const defects=[
        witness=>{ witness.campaignInstance='other-instance'; },
        witness=>{ witness.storageToken=''; },
        witness=>{ witness.draftSource.version='f'.repeat(64); },
        witness=>{ witness.messages[1].value.id='other-message'; },
        witness=>{ witness.set.selectedRevisionId='other-revision'; },
        witness=>{ witness.messages[0].ordinal=-1; },
        witness=>{ witness.messages[1].value.precontext='private-debug'; },
    ];
    for(const defect of defects) {
        const forged=structuredClone(source),last=forged.operationFacts.at(-1); defect(last.witness); last.witnessDigest=hash(JSON.stringify(last.witness));
        expect(()=>f.repository.observe(forged,'forged-witness')).toThrow(/invalid-shadow-lifecycle-witness|invalid-revision-pointer|prohibited-structured-material/);
        expect(f.db.prepare('SELECT count(*) n FROM shadow_observations').get().n).toBe(0);
        expect(f.db.prepare('SELECT count(*) n FROM shadow_operations').get().n).toBe(0);
    }
    f.repository.observe(source,'accepted'); const retained=f.db.prepare('SELECT source_witness,witness_digest FROM shadow_operations ORDER BY ordinal DESC LIMIT 1').get();
    expect(retained).toEqual({ source_witness:JSON.stringify(operation.witness),witness_digest:operation.witnessDigest });
    expect(()=>f.db.prepare("UPDATE shadow_operations SET source_witness='{}'").run()).toThrow('immutable-shadow-lifecycle-witness');
});
it('allocates typed source child identities once and retains exact lifecycle aliases across restart',async()=>{
    const f=await fixture(),source=await nextAcceptance(f); f.repository.observe(source,'accepted');
    const operation=source.operationFacts.at(-1),set=operation.witness.set,bindings=new ShadowIdentityBindingRepository(f.db,f.imported.campaign,operation.key);
    expect(()=>bindings.draft({ ...set,archivedUserText:'changed-action' })).toThrow('shadow-binding-witness-conflict');
    expect(()=>bindings.draft(set)).toThrow('shadow-binding-requires-transaction');
    const mapped=liveTransaction(f.db,()=>bindings.draft(set)),count=f.db.prepare('SELECT count(*) n FROM shadow_identity_bindings').get().n;
    expect(mapped.id).not.toBe(set.id); expect(mapped.revisions[0].text).toBe(set.revisions[0].text); expect(mapped.revisions[0].hash).toBe(set.revisions[0].hash);
    expect(liveTransaction(f.db,()=>bindings.draft(set))).toEqual(mapped); expect(f.db.prepare('SELECT count(*) n FROM shadow_identity_bindings').get().n).toBe(count);
    const split=new CoreSplitRepository(f.db,f.imported.campaign);
    expect(split.resolve(set.id,'draft')).toBe(mapped.id); expect(split.alias(mapped.selectedRevisionId,'revision')).toBe(set.selectedRevisionId);
    expect(()=>f.db.prepare("UPDATE shadow_identity_bindings SET source_locator='changed'").run()).toThrow('immutable-shadow-binding');
    expect(()=>f.db.prepare('DELETE FROM shadow_identity_bindings').run()).toThrow('immutable-shadow-binding');
    f.db.close(); const reopened=openLiveCampaignDb({ file:f.file,mode:'open-live',binding:f.binding }); handles.push(reopened);
    expect(liveTransaction(reopened,()=>new ShadowIdentityBindingRepository(reopened,f.imported.campaign,operation.key).draft(set))).toEqual(mapped);
    expect(reopened.prepare('SELECT sum(first_write) n FROM domain_authority').get().n).toBe(0);
});
it('does not certify unmaterialized shadow aliases even when their observation digest is current',async()=>{
    const f=await fixture(); f.repository.observe(f.source,'initial');
    liveTransaction(f.db,()=>new ShadowIdentityBindingRepository(f.db,f.imported.campaign,f.source.operationFacts[0].key).bind('message','unrelated-source-alias','forged-locator'));
    const result=f.repository.verify({ snapshot:f.snapshot,remainders:f.imported.remainders,source:f.source });
    expect(result.ready).toBe(false); expect(result.verification.findings.map(row=>row.code)).toContain('shadow-binding-without-projection');
});
it('projects a new closed legacy acceptance with exact lifecycle, outcome and durable residual obligation without latching',async()=>{
    const f=await fixture(); f.repository.observe(f.source,'initial'); f.repository.verify({ snapshot:f.snapshot,remainders:f.imported.remainders,source:f.source });
    const source=await nextAcceptance(f),bytes=f.legacy.read('.state.json'),journal=f.legacy.read('.acceptance.json'); f.repository.observe(source,'next-acceptance');
    const options=projectionOptions(f);
    const projected=f.repository.projectNext(options); expect(projected.status).toBe('projected');
    expect(f.db.prepare('SELECT count(*) n FROM turns').get().n).toBe(2);
    expect(f.db.prepare('SELECT sum(first_write) n FROM domain_authority').get().n).toBe(0);
    const step=f.db.prepare("SELECT * FROM legacy_effect_steps WHERE status='pending'").get(),after=JSON.parse(Buffer.from(JSON.parse(step.operations).afterBase64,'base64'));
    expect(after.state.context.worldDay).toBe(3); expect(after.state.messages.at(-1)).toEqual({ compatibilityRef:'assistant-next',timestamp:4 });
    const view=new LiveProjectionRepository(f.db,f.imported.campaign).project(after,{ messageLimit:20,includeIndex:true });
    expect(view.state.messages.at(-1)).toMatchObject({ id:'assistant-next',content:'A second exact Story.',sceneId:'002' });
    const operation=source.operationFacts.at(-1),outcome=f.db.prepare('SELECT semantic,result FROM command_outcomes WHERE logical_key=?').get(operation.key);
    expect(outcome.semantic).toBe(operation.record.semanticRequest); expect(JSON.parse(outcome.result)).toEqual(operation.record.outcome);
    expect(f.repository.status(source).ready).toBe(false); expect(f.legacy.read('.state.json')).toEqual(bytes); expect(f.legacy.read('.acceptance.json')).toEqual(journal);
    f.db.close(); const reopened=openLiveCampaignDb({ file:f.file,mode:'open-live',binding:f.binding }); handles.push(reopened);
    expect(new ShadowRepository(reopened,f.imported.campaign).projectNext()).toEqual({ status:'idle' }); expect(reopened.prepare("SELECT count(*) n FROM legacy_effect_steps WHERE status='pending'").get().n).toBe(1);
});
it('projects recorded shared health through the production field adapter and preserves nested noncore HP annotations',async()=>{
    const f=await fixture({ health:true }); f.repository.observe(f.source,'initial'); f.repository.verify({ snapshot:f.snapshot,remainders:f.imported.remainders,source:f.source });
    const source=await nextAcceptance(f,{ characterProfileData:{ hp:{ current:8,max:10,note:'presentation' } } }); f.repository.observe(source,'health-acceptance');
    const result=f.repository.projectNext(projectionOptions(f)); expect(result.status).toBe('projected');
    expect(f.db.prepare('SELECT current,maximum FROM health_resources').get()).toEqual({ current:8,maximum:10 });
    expect(f.db.prepare("SELECT count(*) n FROM change_set_records WHERE domain='health-conditions' AND change_set=?").get(result.changeSet).n).toBe(1);
    const step=f.db.prepare("SELECT operations FROM legacy_effect_steps WHERE status='pending'").get(),after=JSON.parse(Buffer.from(JSON.parse(step.operations).afterBase64,'base64'));
    expect(after.state.context.characterProfileData.hp).toEqual({ note:'presentation' }); expect(f.db.prepare('SELECT sum(first_write) n FROM domain_authority').get().n).toBe(0);
});
it('projects recorded actor creation, condition and structured inventory with SQLite identities and exact source reconstruction',async()=>{
    const f=await fixture({ health:true }); f.repository.observe(f.source,'initial'); f.repository.verify({ snapshot:f.snapshot,remainders:f.imported.remainders,source:f.source });
    const source=await nextAcceptance(f,{ playerCharacter:{ id:'pc',name:'Player',aliases:[],isPC:true,condition:'wounded' },currentPlaceId:'new-place',currentFeature:'gate',inventoryItems:[{ id:'new-item',name:'Rope',qty:2,category:'misc',notes:'keep annotation' }] },{ npcs:[{ id:'new-npc',name:'Guide',aliases:['Scout'],isPC:false,condition:'healthy',goals:['keep goal'] }],locations:[{ id:'new-place',name:'North gate',aliases:[],description:'keep description' }],onStageNpcIds:['new-npc'] });
    f.repository.observe(source,'creation-acceptance'); expect(f.repository.projectNext(projectionOptions(f)).status).toBe('projected');
    const step=f.db.prepare("SELECT operations FROM legacy_effect_steps WHERE status='pending'").get(),after=JSON.parse(Buffer.from(JSON.parse(step.operations).afterBase64,'base64'));
    expect(after.npcs).toEqual([{ compatibilityRef:'new-npc',goals:['keep goal'] }]); expect(after.state.context.inventoryRemainders).toEqual([{ compatibilityRef:'new-item',notes:'keep annotation' }]);
    const reconstructed=new CoreSplitRepository(f.db,f.imported.campaign).join(after);
    expect(reconstructed.state).toEqual(JSON.parse(f.legacy.read('.state.json'))); expect(reconstructed.npcs).toEqual(JSON.parse(f.legacy.read('.npcs.json'))); expect(reconstructed.locations).toEqual(JSON.parse(f.legacy.read('.locations.json')));
    const aliases=f.db.prepare('SELECT kind,alias,canonical_id FROM runtime_aliases ORDER BY kind,alias').all(); expect(aliases.map(row=>row.alias)).toEqual(['new-npc','new-place','new-item']); expect(aliases.every(row=>row.canonical_id.startsWith('sid:1:c:'))).toBe(true);
    expect(f.db.prepare('SELECT DISTINCT command_id FROM runtime_aliases').all()).toEqual(f.db.prepare('SELECT command_id FROM change_sets WHERE commit_sequence=(SELECT max(sequence) FROM commits)').all());
    expect(f.db.prepare('SELECT sum(first_write) n FROM domain_authority').get().n).toBe(0);
    for(const pending of new AcceptanceRepository(f.db,f.imported.campaign).pendingEffects()) new AcceptanceRepository(f.db,f.imported.campaign).markEffect(pending,'applied');
    captureSnapshot({ ...f.options,artifactRoot:path.join(f.root,'snapshots'),artifactKey:'new-actors' });
    const proof=f.repository.verify({ snapshot:path.join(f.root,'snapshots/new-actors/snapshot'),baselineSnapshot:f.snapshot,remainders:after,source });
    expect(proof.verification.findings).toEqual([]); expect(proof.ready).toBe(true);
    f.imported.remainders=after;
    const updated=await nextAcceptance(f,{ characterProfileData:{ hp:{ current:6,max:10,note:'presentation' } },inventoryItems:[{ id:'new-item',name:'Rope',qty:1,category:'misc',notes:'keep annotation' }] },{ npcs:[{ id:'new-npc',name:'Guide',aliases:['Scout'],isPC:false,condition:'critical',goals:['keep goal'] }],onStageNpcIds:['new-npc'] });
    f.repository.observe(updated,'updated-core'); expect(f.repository.projectNext(projectionOptions(f)).status).toBe('projected'); const latest=completeProjectionRemainder(f);
    captureSnapshot({ ...f.options,artifactRoot:path.join(f.root,'snapshots'),artifactKey:'updated-core' });
    const compared=f.repository.verify({ snapshot:path.join(f.root,'snapshots/updated-core/snapshot'),baselineSnapshot:f.snapshot,remainders:latest,source:updated });
    expect(compared.verification.findings).toEqual([]); expect(compared.ready).toBe(true);
    expect(f.db.prepare("SELECT value,version,ended_commit IS NOT NULL AS ended FROM conditions WHERE code='legacy-condition' AND entity=(SELECT canonical_id FROM runtime_aliases WHERE alias='new-npc') ORDER BY version").all()).toEqual([{ value:'healthy',version:1,ended:1 },{ value:'critical',version:2,ended:0 }]);
    f.imported.remainders=latest;
    const retired=await nextAcceptance(f,{ inventoryItems:[] },{ npcs:[],onStageNpcIds:[] }); f.repository.observe(retired,'retired-core');
    expect(f.repository.projectNext(projectionOptions(f)).status).toBe('projected'); const retiredRemainders=completeProjectionRemainder(f);
    captureSnapshot({ ...f.options,artifactRoot:path.join(f.root,'snapshots'),artifactKey:'retired-core' });
    const final=f.repository.verify({ snapshot:path.join(f.root,'snapshots/retired-core/snapshot'),baselineSnapshot:f.snapshot,remainders:retiredRemainders,source:retired });
    expect(final.verification.findings).toEqual([]); expect(final.ready).toBe(true);
    expect(f.db.prepare('SELECT count(*) n FROM entities WHERE tombstone=1').get().n).toBe(1); expect(f.db.prepare('SELECT count(*) n FROM items WHERE tombstone=1').get().n).toBe(1);
});
it('defers acceptance projection when a recorded replacement reveals an unrecorded legacy save',async()=>{
    const f=await fixture(); f.repository.observe(f.source,'initial'); f.repository.verify({ snapshot:f.snapshot,remainders:f.imported.remainders,source:f.source });
    const index=JSON.parse(f.legacy.read('.archive.index.json')); index[0].annotation='unrecorded save'; f.legacy.write('.archive.index.json',index);
    const source=await nextAcceptance(f); f.repository.observe(source,'changed-index');
    expect(f.repository.projectNext(projectionOptions(f))).toMatchObject({ status:'typed-reimport-required',reason:'unrecorded-source-save-requires-typed-reimport' });
    expect(f.db.prepare('SELECT count(*) n FROM shadow_identity_bindings').get().n).toBe(0); expect(f.db.prepare('SELECT count(*) n FROM turns').get().n).toBe(1); expect(f.repository.status(source).ready).toBe(false);
});
for(const point of ['lifecycle','narrative','core','receipt','before-commit']) it(`rolls back closed acceptance projection at ${point} and resumes without duplicate children or outcomes`,async()=>{
    const f=await fixture(); f.repository.observe(f.source,'initial'); f.repository.verify({ snapshot:f.snapshot,remainders:f.imported.remainders,source:f.source });
    const source=await nextAcceptance(f); f.repository.observe(source,'next-acceptance'); const head=f.db.prepare('SELECT * FROM canonical_head').get();
    expect(()=>f.repository.projectNext({ ...projectionOptions(f),boundary:actual=>{ if(actual===point) throw new Error('projection-interrupted'); } })).toThrow('projection-interrupted');
    expect(f.db.prepare('SELECT * FROM canonical_head').get()).toEqual(head);
    for(const table of ['turns','draft_sets','command_outcomes','legacy_history_receipts']) expect(f.db.prepare(`SELECT count(*) n FROM ${table}`).get().n,table).toBe(1);
    for(const table of ['shadow_identity_bindings','legacy_effect_batches','legacy_effect_steps']) expect(f.db.prepare(`SELECT count(*) n FROM ${table}`).get().n,table).toBe(0);
    expect(f.db.prepare('SELECT status FROM shadow_operations ORDER BY ordinal DESC LIMIT 1').get().status).toBe('captured');
    f.db.close(); const reopened=openLiveCampaignDb({ file:f.file,mode:'open-live',binding:f.binding }); handles.push(reopened);
    expect(new ShadowRepository(reopened,f.imported.campaign).projectNext(projectionOptions(f)).status).toBe('projected');
    expect(reopened.prepare('SELECT count(*) n FROM turns').get().n).toBe(2); expect(reopened.prepare('SELECT sum(first_write) n FROM domain_authority').get().n).toBe(0);
});
it('projects after a successful mounted legacy acceptance and reconciles only candidate remainders',async()=>{
    const f=await fixture(),{ authority,file,remainderFile }=mountShadow(f); authority.observeShadow('source');
    const app=express(),failures=[]; let sourceBytes;
    app.use('/api/campaigns/:id',captureLegacyShadowOperations(authority,{ onFailure:code=>failures.push(code) }));
    app.post('/api/campaigns/:id/next',async(_req,res)=>{ await nextAcceptance(f); sourceBytes=f.legacy.read('.state.json'); res.json({ accepted:true }); });
    expect((await request(app).post('/api/campaigns/source/next')).body).toEqual({ accepted:true }); expect(failures).toEqual([]);
    expect(authority.resolve('source')).toMatchObject({ selection:'legacy',stage:'shadow',firstWrite:false }); expect(()=>authority.readStory('source')).toThrow('candidate-authority-unavailable');
    const remainder=JSON.parse(fs.readFileSync(remainderFile)); expect(remainder.state.context.worldDay).toBe(3); expect(remainder.state.messages.at(-1)).toEqual({ compatibilityRef:'assistant-next',timestamp:4 });
    expect(f.legacy.read('.state.json')).toEqual(sourceBytes);
    expect((await request(app).post('/api/campaigns/source/next')).body).toEqual({ accepted:true }); expect(failures).toEqual([]);
    expect(JSON.parse(fs.readFileSync(remainderFile)).state.messages.at(-1)).toEqual({ compatibilityRef:'assistant-next-2',timestamp:4 });
    expect(f.legacy.read('.state.json')).toEqual(sourceBytes);
    captureSnapshot({ ...f.options,artifactRoot:path.join(f.root,'snapshots'),artifactKey:'mounted-current' }); const snapshot=path.join(f.root,'snapshots/mounted-current/snapshot');
    const proof=authority.verifyShadow('source',{ snapshot,baselineSnapshot:f.snapshot });
    expect(proof.verification.findings).toEqual([]); expect(proof.ready).toBe(true);
    expect(()=>authority.readStory('source')).toThrow('candidate-authority-unavailable');
    expect(()=>authority.verifyShadow('source',{ snapshot,baselineSnapshot:f.snapshot,remainders:{ state:{ context:{},messages:[] } } })).toThrow('shadow-remainders-mismatch');
    const originalRemainder=fs.readFileSync(remainderFile),changed=JSON.parse(originalRemainder); changed.state.context.worldDay=999; fs.writeFileSync(remainderFile,JSON.stringify(changed));
    expect(authority.observeShadow('source')).toMatchObject({ ready:false,remainderCurrent:false });
    fs.writeFileSync(remainderFile,originalRemainder);
    expect(authority.observeShadow('source').ready).toBe(false);
    expect(authority.verifyShadow('source',{ snapshot,baselineSnapshot:f.snapshot }).ready).toBe(true);
    fs.writeFileSync(remainderFile,JSON.stringify(JSON.parse(originalRemainder),null,2));
    expect(authority.observeShadow('source')).toMatchObject({ ready:false,remainderCurrent:false });
    fs.writeFileSync(remainderFile,originalRemainder); expect(authority.observeShadow('source').ready).toBe(false);
    expect(authority.verifyShadow('source',{ snapshot,baselineSnapshot:f.snapshot }).ready).toBe(true);
    authority.close();
    const db=openLiveCampaignDb({ file,mode:'inspect-readonly',binding:f.binding }); handles.push(db);
    expect(db.prepare('SELECT count(*) n FROM turns').get().n).toBe(3); expect(db.prepare("SELECT count(*) n FROM legacy_effect_batches WHERE status='completed'").get().n).toBe(2);
    expect(db.prepare('SELECT count(*) n FROM draft_transitions').get().n).toBe(4); expect(db.prepare('SELECT sum(first_write) n FROM domain_authority').get().n).toBe(0);
},15000);
it('recovers a committed shadow acceptance remainder obligation after reopen without rerunning acceptance',async()=>{
    const f=await fixture(); f.repository.observe(f.source,'initial'); f.repository.verify({ snapshot:f.snapshot,remainders:f.imported.remainders,source:f.source });
    const source=await nextAcceptance(f); f.repository.observe(source,'next-acceptance'); expect(f.repository.projectNext(projectionOptions(f)).status).toBe('projected');
    expect(()=>f.repository.verify({ snapshot:f.snapshot,remainders:f.imported.remainders,source })).toThrow('shadow-remainder-recovery-required');
    const bytes=f.legacy.read('.state.json'),journal=f.legacy.read('.acceptance.json'),{ authority,file,remainderFile }=mountShadow(f);
    expect(authority.observeShadow('source').error).toBeUndefined(); expect(authority.observeShadow('source').projection).toMatchObject({ processed:0,status:'idle' });
    expect(JSON.parse(fs.readFileSync(remainderFile)).state.context.worldDay).toBe(3); expect(f.legacy.read('.state.json')).toEqual(bytes); expect(f.legacy.read('.acceptance.json')).toEqual(journal);
    authority.close(); const db=openLiveCampaignDb({ file,mode:'inspect-readonly',binding:f.binding }); handles.push(db);
    expect(db.prepare('SELECT count(*) n FROM turns').get().n).toBe(2); expect(db.prepare("SELECT count(*) n FROM legacy_effect_batches WHERE status='completed'").get().n).toBe(1); expect(db.prepare('SELECT sum(first_write) n FROM domain_authority').get().n).toBe(0);
});
it('retains exact closed P3 records across restart and compares acknowledgement advancement without changing their facts',async()=>{
    const f=await fixture();
    expect(f.repository.observe(f.before,'commit-before-ack')).toMatchObject({ ready:false,operations:{ captured:1,uncompared:1,divergent:0 } });
    const first=f.db.prepare('SELECT * FROM shadow_operations').get();
    expect(first.record).toBe(JSON.stringify(f.before.operationFacts[0].record)); expect(JSON.parse(first.record).acknowledged).toBe(false);
    expect(f.repository.pendingOperations({ limit:1 })[0]).toMatchObject({ operation_key:first.operation_key,ordinal:1,record:f.before.operationFacts[0].record });
    expect(f.repository.pendingOperations({ after:1,limit:1 })).toEqual([]);
    expect(()=>f.repository.pendingOperations({ limit:201 })).toThrow('invalid-shadow-operation-page');
    expect(()=>f.db.prepare('UPDATE shadow_operations SET record=?').run('{}')).toThrow('immutable-shadow-operation-facts');
    expect(f.repository.projectNext()).toMatchObject({ status:'already-projected',operationKey:first.operation_key });
    expect(f.repository.observe(f.source,'acknowledged')).toMatchObject({ operations:{ captured:1,uncompared:1,divergent:0 } });
    expect(f.repository.verify({ snapshot:f.snapshot,remainders:f.imported.remainders,source:f.source }).ready).toBe(true);
    f.db.close(); const reopened=openLiveCampaignDb({ file:f.file,mode:'open-live',binding:f.binding }); handles.push(reopened);
    expect(reopened.prepare('SELECT record,status FROM shadow_operations').get()).toEqual({ record:first.record,status:'compared' });
    expect(new ShadowRepository(reopened,f.imported.campaign).status(f.source).ready).toBe(true);
    expect(reopened.prepare('SELECT sum(first_write) n FROM domain_authority').get().n).toBe(0);
});
it('keeps imported maintenance distinct from new shadow commits across repeated verification and reopen',async()=>{
    const f=await fixture({ maintained:true }); f.repository.observe(f.source,'initial');
    expect(f.repository.projectNext().status).toBe('already-projected'); expect(f.repository.projectNext().status).toBe('already-projected');
    expect(f.db.prepare('SELECT DISTINCT projected_commit FROM shadow_operations').all()).toEqual([{ projected_commit:null }]);
    for(let pass=0;pass<2;pass++) expect(f.repository.verify({ snapshot:f.snapshot,remainders:f.imported.remainders,source:f.source }).ready).toBe(true);
    f.db.close(); const reopened=openLiveCampaignDb({ file:f.file,mode:'open-live',binding:f.binding }); handles.push(reopened);
    const repository=new ShadowRepository(reopened,f.imported.campaign);
    expect(repository.verify({ snapshot:f.snapshot,remainders:f.imported.remainders,source:f.source }).ready).toBe(true);
});
it('invalidates readiness if audited provenance, required work, history or search evidence changes after verification',async()=>{
    const f=await fixture(); f.repository.observe(f.source,'initial');
    expect(f.repository.verify({ snapshot:f.snapshot,remainders:f.imported.remainders,source:f.source }).ready).toBe(true);
    const changes=[
        "UPDATE provenance SET writer='unexpected-writer'",
        'DELETE FROM change_sets',
        "UPDATE dirty_artifacts SET source_version='unexpected-version'",
        'UPDATE fts_sources SET active=0',
        "UPDATE canonical_fts SET text='unexpected-indexed-prose'",
        `INSERT INTO draft_transitions SELECT id,'unexpected-transition','{}','{}' FROM campaigns`,
        'DELETE FROM command_aliases',
        "UPDATE adoption_sources SET hash='unexpected-source-hash'",
    ];
    for(const change of changes) {
        f.db.exec('SAVEPOINT evidence_drift');
        try {
            expect(f.db.prepare(change).run().changes,change).toBeGreaterThan(0);
            expect(f.repository.status(f.source).ready,change).toBe(false);
        } finally { f.db.exec('ROLLBACK TO evidence_drift'); f.db.exec('RELEASE evidence_drift'); }
        expect(f.repository.status(f.source).ready,change).toBe(true);
    }
    f.db.close(); const reopened=openLiveCampaignDb({ file:f.file,mode:'open-live',binding:f.binding }); handles.push(reopened);
    expect(new ShadowRepository(reopened,f.imported.campaign).status(f.source).ready).toBe(true);
});
for(const mode of ['changed','dropped','reordered']) it(`persists divergence for ${mode} recorded operations without replacing original evidence`,async()=>{
    const f=await fixture(); f.repository.observe(f.source,'initial'); f.repository.verify({ snapshot:f.snapshot,remainders:f.imported.remainders,source:f.source });
    const first=f.db.prepare('SELECT record FROM shadow_operations').get().record,journal=JSON.parse(f.legacy.read('.acceptance.json'));
    if(mode==='changed') journal.commands[0].frozen.preparation.worldmapInputs.worldSeed='changed-after-commit';
    else if(mode==='dropped') journal.commands=[];
    else {
        const patch=journal.commands[0].steps.flatMap(step=>step.patches ?? []).find(patch=>patch.after?.value && !Array.isArray(patch.after.value) && typeof patch.after.value==='object' && Object.keys(patch.after.value).length>1);
        if(!patch) throw new Error('missing-byte-significant-patch-fixture');
        patch.after.value=Object.fromEntries(Object.entries(patch.after.value).reverse());
    }
    f.legacy.write('.acceptance.json',journal);
    const changed=readShadowSource(f.options),status=f.repository.observe(changed,'independent-source-check');
    expect(status.ready).toBe(false); expect(status.operations.divergent).toBe(1);
    expect(f.db.prepare('SELECT record FROM shadow_operations').get().record).toBe(first);
    expect(f.db.prepare('SELECT status,error_code FROM shadow_backlog ORDER BY ordinal DESC LIMIT 1').get()).toEqual({ status:'divergent',error_code:'closed-shadow-operation-evidence-conflict' });
    expect(()=>f.repository.verify({ snapshot:f.snapshot,remainders:f.imported.remainders,source:changed })).toThrow('closed-shadow-operation-evidence-conflict');
    f.db.close(); const reopened=openLiveCampaignDb({ file:f.file,mode:'open-live',binding:f.binding }); handles.push(reopened);
    expect(new ShadowRepository(reopened,f.imported.campaign).status(changed).operations.divergent).toBe(1);
});
it('captures real completed maintenance after acceptance in source-head order and does not pretend capture updated canonical wording',async()=>{
    const f=await fixture(); f.repository.observe(f.source,'initial'); f.repository.verify({ snapshot:f.snapshot,remainders:f.imported.remainders,source:f.source });
    const before=f.legacy.read('.archive.md'),after=Buffer.from(before.toString('utf8').replace('Selected Story.','Maintained Story.'));
    expect(maintainLegacyArchive(f.legacy.directory,'source',[{ target:'archive',after }])).toBe(true);
    const changed=readShadowSource(f.options),status=f.repository.observe(changed,'maintenance-committed');
    expect(changed.operations.map(row=>row.kind)).toEqual(['recorded-legacy-acceptance','recorded-legacy-maintenance']);
    const rows=f.db.prepare('SELECT kind,before_head,after_head,record,status FROM shadow_operations ORDER BY ordinal').all();
    expect(rows.map(row=>row.kind)).toEqual(['acceptance','maintenance']); expect(rows[1].before_head).toBe(rows[0].after_head);
    expect(f.repository.pendingOperations({ limit:1 }).map(row=>row.kind)).toEqual(['maintenance']);
    const plan=f.db.prepare("EXPLAIN QUERY PLAN SELECT record FROM shadow_operations WHERE campaign=? AND status='captured' AND ordinal>? ORDER BY ordinal LIMIT 1").all(f.imported.campaign,0).map(row=>row.detail).join(' ');
    expect(plan).toContain('shadow_operation_pending');
    expect(Buffer.from(JSON.parse(rows[1].record).operations[0].afterBase64,'base64')).toEqual(after);
    expect(status.ready).toBe(false); expect(status.operations.uncompared).toBe(1);
    expect(f.db.prepare('SELECT text FROM turn_revisions r JOIN turns t ON t.campaign=r.campaign AND t.current_revision=r.id').get().text).toBe('Selected Story.');
    expect(f.db.prepare('SELECT sum(first_write) n FROM domain_authority').get().n).toBe(0);
});
it('rejects ambiguous duplicate keys and invalid UTF-8 inside encoded closed effect facts',async()=>{
    const f=await fixture(),original=JSON.parse(f.legacy.read('.acceptance.json'));
    for(const [bytes,error] of [[Buffer.from('{"critical":1,"critical":2}'),'invalid-legacy-json-effect'],[Buffer.from([0x22,0xff,0x22]),'invalid-legacy-encoded-effect']]) {
        const journal=structuredClone(original),step=journal.commands[0].steps.find(row=>row.kind==='replace' && row.target!=='archive');
        if(!step) throw new Error('missing-closed-json-effect-fixture');
        step.afterBase64=bytes.toString('base64'); f.legacy.write('.acceptance.json',journal);
        expect(()=>readShadowSource(f.options)).toThrow(error);
    }
    expect(f.db.prepare('SELECT count(*) n FROM shadow_operations').get().n).toBe(0);
});
for(const defect of ['missing-outcome','unapplied-step']) it(`rejects ${defect} in a source claiming completed acceptance before retaining projection facts`,async()=>{
    const f=await fixture(),journal=JSON.parse(f.legacy.read('.acceptance.json'));
    if(defect==='missing-outcome') delete journal.commands[0].outcome;
    else journal.commands[0].steps[0].status='prepared';
    f.legacy.write('.acceptance.json',journal);
    expect(()=>readShadowSource(f.options)).toThrow('invalid-completed-outcome');
    expect(f.db.prepare('SELECT count(*) n FROM shadow_operations').get().n).toBe(0);
    expect(f.db.prepare('SELECT sum(first_write) n FROM domain_authority').get().n).toBe(0);
});
it('projects recorded maintenance in one SQL decision while preserving original wording, lineage, dirty markers and a false latch',async()=>{
    const f=await fixture(); f.repository.observe(f.source,'initial'); f.repository.verify({ snapshot:f.snapshot,remainders:f.imported.remainders,source:f.source });
    const original=f.db.prepare('SELECT original_revision,current_revision FROM turns').get(),after=Buffer.from(f.legacy.read('.archive.md').toString('utf8').replace('Selected Story.',' Maintained exact wording.'));
    maintainLegacyArchive(f.legacy.directory,'source',[{ target:'archive',after }]);
    const journal=f.legacy.read('.acceptance.json'),source=readShadowSource(f.options); f.repository.observe(source,'maintenance');
    const result=f.repository.projectNext(); expect(result).toMatchObject({ status:'projected',remainderReconciliationRequired:true });
    const sequence=Number(result.head.slice('head-v1:'.length));
    expect(f.db.prepare("SELECT projected_commit FROM shadow_operations WHERE kind='maintenance'").get().projected_commit).toBe(sequence);
    expect(()=>f.db.prepare("UPDATE shadow_operations SET projected_commit=NULL WHERE kind='maintenance'").run()).toThrow('immutable-shadow-projection-commit');
    expect(f.db.prepare("SELECT commit_sequence FROM legacy_history_receipts WHERE kind='maintenance'").get().commit_sequence).toBe(sequence);
    expect(f.db.prepare('SELECT DISTINCT commit_sequence FROM narrative_maintenance').all()).toEqual([{ commit_sequence:sequence }]);
    const turn=f.db.prepare('SELECT original_revision,current_revision FROM turns').get();
    expect(turn.original_revision).toBe(original.original_revision); expect(turn.current_revision).not.toBe(original.current_revision);
    expect(f.db.prepare('SELECT parent_revision,operation_key FROM turn_revision_lineage WHERE revision=?').get(turn.current_revision)).toEqual({ parent_revision:original.current_revision,operation_key:result.operationKey });
    expect(f.db.prepare('SELECT text FROM turn_revisions WHERE id=?').get(turn.current_revision).text).toBe(' Maintained exact wording.');
    expect(f.db.prepare('SELECT text FROM turn_revisions WHERE id=?').get(turn.original_revision).text).toBe('Selected Story.');
    expect(f.db.prepare('SELECT origin,writer FROM provenance WHERE commit_sequence=(SELECT max(sequence) FROM commits)').get()).toEqual({ origin:'migration',writer:'host.shadow-maintenance' });
    expect(f.db.prepare('SELECT source_version FROM dirty_artifacts').get().source_version).toBe(result.head);
    expect(f.db.prepare('SELECT count(*) n FROM change_set_records WHERE change_set=?').get(result.changeSet).n).toBe(1);
    expect(f.db.prepare('SELECT sum(first_write) n FROM domain_authority').get().n).toBe(0);
    expect(f.repository.status(source)).toMatchObject({ ready:false,operations:{ uncompared:1 } });
    expect(f.legacy.read('.archive.md')).toEqual(after); expect(f.legacy.read('.acceptance.json')).toEqual(journal);
    f.db.close(); const reopened=openLiveCampaignDb({ file:f.file,mode:'open-live',binding:f.binding }); handles.push(reopened);
    expect(new ShadowRepository(reopened,f.imported.campaign).projectNext()).toEqual({ status:'idle' });
    expect(reopened.prepare('SELECT count(*) n FROM turn_revisions').get().n).toBe(2);
});
it('projects a recorded archive removal as a retained tombstone without deleting original revisions or recreating source files',async()=>{
    const f=await fixture(); f.repository.observe(f.source,'initial'); f.repository.verify({ snapshot:f.snapshot,remainders:f.imported.remainders,source:f.source });
    const original=f.db.prepare('SELECT id,original_revision FROM turns').get();
    maintainLegacyArchive(f.directory,'source',['archive','index','chapters','timeline'].map(target=>({ target,after:null })));
    const journal=f.legacy.read('.acceptance.json'),source=readShadowSource(f.options); f.repository.observe(source,'clear-committed');
    const result=f.repository.projectNext(); expect(result.status).toBe('projected');
    const turn=f.db.prepare('SELECT id,original_revision,current_revision,tombstone FROM turns').get();
    expect(turn).toEqual({ ...original,current_revision:original.original_revision,tombstone:1 });
    expect(f.db.prepare('SELECT text FROM turn_revisions').get().text).toBe('Selected Story.');
    expect(f.db.prepare('SELECT sum(active) n FROM fts_sources').get().n).toBe(0);
    expect(f.db.prepare('SELECT resulting_version FROM change_set_records WHERE change_set=?').get(result.changeSet).resulting_version).toBe(`tombstone-v1:${original.id}:${Number(result.head.slice('head-v1:'.length))}`);
    expect(f.db.prepare('SELECT sum(first_write) n FROM domain_authority').get().n).toBe(0);
    expect(f.legacy.read('.archive.md')).toBe(null); expect(f.legacy.read('.archive.index.json')).toBe(null); expect(f.legacy.read('.acceptance.json')).toEqual(journal);
    expect(f.repository.status(source).ready).toBe(false);
});
for(const point of ['narrative','receipt','provenance','dirty','before-commit']) it(`rolls back the complete maintenance projection at ${point} and resumes its recorded operation`,async()=>{
    const f=await fixture(); f.repository.observe(f.source,'initial'); f.repository.verify({ snapshot:f.snapshot,remainders:f.imported.remainders,source:f.source });
    maintainLegacyArchive(f.legacy.directory,'source',[{ target:'archive',after:Buffer.from(f.legacy.read('.archive.md').toString('utf8').replace('Selected Story.','Recovered wording.')) }]);
    f.repository.observe(readShadowSource(f.options),'maintenance');
    const before=f.db.prepare('SELECT sequence FROM canonical_head').get().sequence;
    expect(()=>f.repository.projectNext({ boundary:actual=>{ if(actual===point) throw new Error('interrupted'); } })).toThrow('interrupted');
    expect(f.db.prepare('SELECT sequence FROM canonical_head').get().sequence).toBe(before);
    expect(f.db.prepare('SELECT count(*) n FROM turn_revisions').get().n).toBe(1);
    expect(f.db.prepare("SELECT count(*) n FROM legacy_history_receipts WHERE kind='maintenance'").get().n).toBe(0);
    expect(f.db.prepare("SELECT status FROM shadow_operations WHERE kind='maintenance'").get().status).toBe('captured');
    f.db.close(); const reopened=openLiveCampaignDb({ file:f.file,mode:'open-live',binding:f.binding }); handles.push(reopened);
    expect(new ShadowRepository(reopened,f.imported.campaign).projectNext().status).toBe('projected');
    expect(reopened.prepare('SELECT count(*) n FROM turn_revisions').get().n).toBe(2);
    expect(reopened.prepare('SELECT sum(first_write) n FROM domain_authority').get().n).toBe(0);
});
it('projects real legacy maintenance after its successful mounted response while keeping candidate gameplay unavailable',async()=>{
    const f=await fixture(),catalog=createStorageCatalog(f.dataRoot);
    catalog.replace(0,()=>[{ storageKey:'source',rootKey:'shadow-root',phase:'adopting',...f.binding }]);
    const generation=path.join(f.dataRoot,'live-campaigns/shadow-root/generations',f.binding.generation); fs.mkdirSync(path.join(generation,'legacy'),{ recursive:true });
    fs.mkdirSync(path.join(generation,'evidence')); fs.cpSync(f.snapshot,path.join(generation,'evidence/initial'),{ recursive:true });
    f.db.close(); const file=path.join(generation,'campaign.sqlite'); fs.renameSync(f.file,file);
    fs.writeFileSync(path.join(generation,'legacy/remainders.json'),JSON.stringify(f.imported.remainders));
    fs.writeFileSync(path.join(f.dataRoot,'live-campaigns/shadow-root/campaign.json'),JSON.stringify({ format:'live-campaign-v1',...f.binding }));
    catalog.replace(catalog.read().version,entries=>entries.map(row=>({ ...row,phase:'ready' })));
    const authority=createAuthorityRouter({ dataRoot:f.dataRoot }); cleanup.push(()=>authority.close()); cleanup.push(registerCoreAuthority(f.directory,authority));
    authority.observeShadow('source'); expect(authority.verifyShadow('source',{ snapshot:f.snapshot,remainders:f.imported.remainders }).ready).toBe(true);
    const after=Buffer.from(f.legacy.read('.archive.md').toString('utf8').replace('Selected Story.','Mounted projected wording.')),app=express();
    app.use('/api/campaigns/:id',captureLegacyShadowOperations(authority));
    app.post('/api/campaigns/:id/maintenance',(_req,res)=>{ maintainLegacyArchive(f.directory,'source',[{ target:'archive',after }]); res.json({ success:true }); });
    expect((await request(app).post('/api/campaigns/source/maintenance')).body).toEqual({ success:true });
    expect(authority.resolve('source')).toMatchObject({ selection:'legacy',stage:'shadow',firstWrite:false });
    expect(()=>authority.readStory('source')).toThrow('candidate-authority-unavailable');
    expect(authority.observeShadow('source').ready).toBe(false);
    captureSnapshot({ ...f.options,artifactRoot:path.join(f.root,'snapshots'),artifactKey:'maintenance-current' });
    const proof=authority.verifyShadow('source',{ snapshot:path.join(f.root,'snapshots/maintenance-current/snapshot'),baselineSnapshot:f.snapshot });
    expect(proof.verification.findings).toEqual([]); expect(proof.ready).toBe(true);
    authority.close(); const db=openLiveCampaignDb({ file,mode:'inspect-readonly',binding:f.binding }); handles.push(db);
    expect(db.prepare('SELECT r.text FROM turns t JOIN turn_revisions r ON r.campaign=t.campaign AND r.id=t.current_revision').get().text).toBe('Mounted projected wording.');
    expect(db.prepare("SELECT status FROM shadow_operations WHERE kind='maintenance'").get().status).toBe('compared');
    expect(db.prepare('SELECT count(*) n FROM turn_revisions').get().n).toBe(2);
    expect(db.prepare('SELECT sum(first_write) n FROM domain_authority').get().n).toBe(0);
    expect(f.legacy.read('.archive.md')).toEqual(after);
});
it('requires typed reimport when a closed maintenance before-version reveals an unrecorded save',async()=>{
    const f=await fixture(); f.repository.observe(f.source,'initial'); f.repository.verify({ snapshot:f.snapshot,remainders:f.imported.remainders,source:f.source });
    f.legacy.write('.archive.md',f.legacy.read('.archive.md').toString('utf8').replace('Selected Story.','Unrecorded wording.'));
    maintainLegacyArchive(f.legacy.directory,'source',[{ target:'archive',after:Buffer.from(f.legacy.read('.archive.md').toString('utf8').replace('Unrecorded wording.','Final recorded wording.')) }]);
    const source=readShadowSource(f.options); f.repository.observe(source,'maintenance');
    expect(f.repository.projectNext()).toMatchObject({ status:'typed-reimport-required',reason:'unrecorded-source-save-requires-typed-reimport' });
    expect(f.db.prepare('SELECT count(*) n FROM turn_revisions').get().n).toBe(1);
    expect(f.db.prepare("SELECT count(*) n FROM legacy_history_receipts WHERE kind='maintenance'").get().n).toBe(0);
    expect(f.repository.status(source).ready).toBe(false);
});

it('refreshes an unrecorded sealed health and presentation save without replacing canonical adoption',async()=>{
    const f=await fixture({ health:true }); f.repository.observe(f.source,'initial'); f.repository.verify({ snapshot:f.snapshot,remainders:f.imported.remainders,source:f.source });
    const before=f.db.prepare('SELECT * FROM identity_adoptions').all(),state=JSON.parse(f.legacy.read('.state.json'));
    state.context.characterProfileData.hp.current=6; state.context.characterProfileData.hp.note='updated annotation'; state.context.worldDay=7;
    f.legacy.write('.state.json',state);
    const source=readShadowSource(f.options); f.repository.observe(source,'unrecorded-save');
    const artifactRoot=path.join(f.root,'refresh-snapshots'); captureSnapshot({ ...f.options,artifactRoot,artifactKey:'new' }); const snapshot=path.join(artifactRoot,'new/snapshot');
    const result=f.repository.refresh({ snapshot,baselineSnapshot:f.snapshot,source,...projectionOptions(f),assertCurrent:()=>{} });
    expect(result.status).toBe('refreshed');
    const pending=f.db.prepare("SELECT operations FROM legacy_effect_steps WHERE status='pending'").get(),remainders=JSON.parse(Buffer.from(JSON.parse(pending.operations).afterBase64,'base64'));
    f.db.prepare("UPDATE legacy_effect_steps SET status='applied'").run(); f.db.prepare("UPDATE legacy_effect_batches SET status='completed'").run();
    const compared=f.repository.verify({ snapshot,baselineSnapshot:f.snapshot,source,remainders });
    expect(compared.verification.findings).toEqual([]); expect(compared.ready).toBe(true);
    expect(f.db.prepare('SELECT * FROM identity_adoptions').all()).toEqual(before);
    expect(f.db.prepare('SELECT sum(first_write) n FROM domain_authority').get().n).toBe(0);
});

for(const point of ['prepared','core','verified','before-commit']) it(`rolls back sealed shadow refresh at ${point} without changing adoption or source`,async()=>{
    const f=await fixture({ health:true }); f.repository.observe(f.source,'initial'); f.repository.verify({ snapshot:f.snapshot,remainders:f.imported.remainders,source:f.source });
    const state=JSON.parse(f.legacy.read('.state.json')); state.context.characterProfileData.hp.current=5; f.legacy.write('.state.json',state);
    const source=readShadowSource(f.options); f.repository.observe(source,'manual-save');
    const artifactRoot=path.join(f.root,'refresh'); captureSnapshot({ ...f.options,artifactRoot,artifactKey:'current' });
    const before=f.repository.coreDigest(),bytes=f.legacy.read('.state.json');
    expect(()=>f.repository.refresh({ snapshot:path.join(artifactRoot,'current/snapshot'),baselineSnapshot:f.snapshot,source,...projectionOptions(f),assertCurrent:()=>{},boundary:actual=>{ if(actual===point) throw new Error('refresh-interrupted'); } })).toThrow('refresh-interrupted');
    expect(f.repository.coreDigest()).toBe(before); expect(f.legacy.read('.state.json')).toEqual(bytes); expect(f.repository.status(source).ready).toBe(false);
});
it('mounts frozen sealed refresh, publishes its remainder obligation, compares and reopens without candidate gameplay',async()=>{
    const f=await fixture({ health:true });
    const state=JSON.parse(f.legacy.read('.state.json')); state.context.characterProfileData.hp.current=4; state.context.characterProfileData.hp.note='current annotation'; f.legacy.write('.state.json',state);
    const artifactRoot=path.join(f.root,'refresh'); captureSnapshot({ ...f.options,artifactRoot,artifactKey:'current' });
    const snapshot=path.join(artifactRoot,'current/snapshot'),freeze=createCampaignFreeze({ dataRoot:f.dataRoot });
    const mounted=mountShadow(f,{ guardWrite:id=>freeze.assertWrite(id),recoveryFence:(id,token)=>freeze.assertFrozen(id,token) });
    mounted.authority.observeShadow('source'); const prepared=freeze.prepare('source'); await freeze.seal('source',{ token:prepared.token,verifyResolved:()=>{} });
    const bytes=f.legacy.read('.state.json'),result=await mounted.authority.refreshShadow('source',{ snapshot,baselineSnapshot:f.snapshot,freezeToken:prepared.token });
    expect(result.status).toBe('refreshed'); expect(result.comparison.ready).toBe(true); expect(mounted.authority.resolve('source').selection).toBe('legacy');
    expect(JSON.parse(fs.readFileSync(mounted.remainderFile)).state.context.characterProfileData.hp).toEqual({ note:'current annotation' });
    expect(f.legacy.read('.state.json')).toEqual(bytes); mounted.authority.close();
    const reopened=createAuthorityRouter({ dataRoot:f.dataRoot }); cleanup.push(()=>reopened.close()); expect(reopened.observeShadow('source').ready).toBe(true);
    expect(()=>reopened.readStory('source')).toThrow('candidate-authority-unavailable');
});
it('preserves independent audit when recorded acceptance follows an explicit sealed refresh',async()=>{
    const f=await fixture({ health:true }); f.repository.observe(f.source,'initial'); f.repository.verify({ snapshot:f.snapshot,remainders:f.imported.remainders,source:f.source });
    const state=JSON.parse(f.legacy.read('.state.json')); state.context.characterProfileData.hp.current=6; f.legacy.write('.state.json',state);
    const source=readShadowSource(f.options); f.repository.observe(source,'manual'); const artifactRoot=path.join(f.root,'refresh'); captureSnapshot({ ...f.options,artifactRoot,artifactKey:'manual' });
    f.repository.refresh({ snapshot:path.join(artifactRoot,'manual/snapshot'),baselineSnapshot:f.snapshot,source,...projectionOptions(f),assertCurrent:()=>{} }); const remainders=completeProjectionRemainder(f);
    const current=await nextAcceptance(f,{ characterProfileData:{ hp:{ current:3,max:10,note:'presentation' } } }); f.repository.observe(current,'new-acceptance');
    const options={ remainders,makeLegacyStep:after=>{ const bytes=Buffer.from(JSON.stringify(after)); return { target:'legacy/remainders.json',beforeVersion:byteVersion(Buffer.from(JSON.stringify(remainders))),afterVersion:byteVersion(bytes),afterBase64:bytes.toString('base64') }; } };
    while(f.repository.pendingOperations().length) expect(['projected','already-projected']).toContain(f.repository.projectNext(options).status);
    const final=completeProjectionRemainder(f); captureSnapshot({ ...f.options,artifactRoot,artifactKey:'accepted' });
    const compared=f.repository.verify({ snapshot:path.join(artifactRoot,'accepted/snapshot'),baselineSnapshot:f.snapshot,source:current,remainders:final });
    expect(compared.verification.findings).toEqual([]); expect(compared.ready).toBe(true);
});

it('refreshes explicit new PC, NPC, place, on-stage state and inventory through the shared field adapters',async()=>{
    const f=await fixture(); f.repository.observe(f.source,'initial'); f.repository.verify({ snapshot:f.snapshot,remainders:f.imported.remainders,source:f.source });
    const state=JSON.parse(f.legacy.read('.state.json'));
    state.context={ ...state.context,playerCharacter:{ id:'new-pc',name:'Player',condition:'healthy' },characterProfileData:{ name:'Player',hp:{ current:8,max:10 } },currentPlaceId:'new-place',currentFeature:'gate',inventoryItems:[{ id:'new-item',name:'Coin',qty:2,notes:'keep' }] }; state.onStageNpcIds=['new-npc'];
    f.legacy.write('.state.json',state); f.legacy.write('.npcs.json',[{ id:'new-npc',name:'Keeper',condition:'wounded',goals:'keep process' }]); f.legacy.write('.locations.json',[{ id:'new-place',name:'Inn',description:'keep prose' }]);
    const source=readShadowSource(f.options); f.repository.observe(source,'new-explicit-fields'); const artifactRoot=path.join(f.root,'refresh'); captureSnapshot({ ...f.options,artifactRoot,artifactKey:'new' }); const snapshot=path.join(artifactRoot,'new/snapshot');
    const result=f.repository.refresh({ snapshot,baselineSnapshot:f.snapshot,source,...projectionOptions(f),assertCurrent:()=>{} }); expect(result.status).toBe('refreshed');
    const remainders=completeProjectionRemainder(f),compared=f.repository.verify({ snapshot,baselineSnapshot:f.snapshot,source,remainders }); expect(compared.verification.findings).toEqual([]); expect(compared.ready).toBe(true);
    expect(remainders.npcs[0]).toEqual({ compatibilityRef:'new-npc',goals:'keep process' }); expect(f.db.prepare('SELECT sum(first_write) n FROM domain_authority').get().n).toBe(0);
});
it('refreshes an explicit inventory collection holder without a PC and retains its byte evidence',async()=>{
    const f=await fixture(); f.repository.observe(f.source,'initial'); f.repository.verify({ snapshot:f.snapshot,remainders:f.imported.remainders,source:f.source });
    const state=JSON.parse(f.legacy.read('.state.json')); state.context.inventoryItems=[{ id:'new-item',name:'Coin',qty:1 }]; f.legacy.write('.state.json',state);
    const source=readShadowSource(f.options); f.repository.observe(source,'new-inventory'); const artifactRoot=path.join(f.root,'refresh'); captureSnapshot({ ...f.options,artifactRoot,artifactKey:'items' }); const snapshot=path.join(artifactRoot,'items/snapshot');
    f.repository.refresh({ snapshot,baselineSnapshot:f.snapshot,source,...projectionOptions(f),assertCurrent:()=>{} }); const remainders=completeProjectionRemainder(f);
    const compared=f.repository.verify({ snapshot,baselineSnapshot:f.snapshot,source,remainders }); expect(compared.verification.findings).toEqual([]); expect(compared.ready).toBe(true);
    const binding=f.db.prepare('SELECT container_id FROM shadow_refreshes').get(); expect(binding.container_id).toBeTruthy(); expect(()=>f.db.prepare('DELETE FROM shadow_refreshes').run()).toThrow('immutable-shadow-refresh');
});

it('binds pre-first-write rollback to the latest verified final journal while retaining the original adoption map',async()=>{
    const f=await fixture({ health:true }); f.repository.observe(f.source,'initial'); f.repository.verify({ snapshot:f.snapshot,remainders:f.imported.remainders,source:f.source });
    const source=await nextAcceptance(f); f.repository.observe(source,'later-story'); while(f.repository.pendingOperations().length) expect(['projected','already-projected']).toContain(f.repository.projectNext(projectionOptions(f)).status);
    const remainders=completeProjectionRemainder(f),artifactRoot=path.join(f.root,'final-source'); captureSnapshot({ ...f.options,artifactRoot,artifactKey:'final' }); const snapshot=path.join(artifactRoot,'final/snapshot');
    const verified=f.repository.verify({ snapshot,baselineSnapshot:f.snapshot,source,remainders }); expect(verified.ready).toBe(true);
    const original=f.db.prepare('SELECT * FROM identity_adoptions').all(),manifest=verified.verification.manifest;
    liveTransaction(f.db,()=>{ const control=new AuthorityRepository(f.db,f.imported.campaign);control.transition('verify',{ sourceDigest:manifest,proofDigest:verified.verification.semanticDigest });control.transition('prepare-cutover');control.transition('commit-cutover',{ nextEpoch:2 });control.transition('rollback',{ nextEpoch:3 }); });
    const journal=new AdoptedLegacyJournalRepository(f.db,f.imported.campaign); expect(()=>journal.bootstrap(f.legacy.read('.acceptance.json'),f.imported.manifest)).toThrow('rollback-final-source-mismatch');
    journal.bootstrap(f.legacy.read('.acceptance.json'),manifest); expect(journal.control().head).toBe(source.head); expect(f.db.prepare('SELECT * FROM identity_adoptions').all()).toEqual(original); expect(f.db.prepare('SELECT sum(first_write) n FROM domain_authority').get().n).toBe(0);
});

it('projects the actual first-party inventory scan display alongside structured rows without a second writable inventory',async()=>{
    const f=await fixture(); f.repository.observe(f.source,'initial'); f.repository.verify({ snapshot:f.snapshot,remainders:f.imported.remainders,source:f.source });
    const source=await nextAcceptance(f,{ inventoryItems:[{ id:'scan-item',name:'Coin',qty:2,notes:'keep' }],inventory:'- 2x Coin' }); f.repository.observe(source,'inventory-scan');
    while(f.repository.pendingOperations().length) expect(['projected','already-projected']).toContain(f.repository.projectNext(projectionOptions(f)).status);
    const remainders=completeProjectionRemainder(f),artifactRoot=path.join(f.root,'scan');captureSnapshot({ ...f.options,artifactRoot,artifactKey:'final' });
    const compared=f.repository.verify({ snapshot:path.join(artifactRoot,'final/snapshot'),baselineSnapshot:f.snapshot,source,remainders }); expect(compared.verification.findings).toEqual([]);expect(compared.ready).toBe(true);
    expect(remainders.state.context).not.toHaveProperty('inventory');expect(remainders.state.context.inventoryRemainders).toEqual([{ compatibilityRef:'scan-item',notes:'keep' }]);
});
