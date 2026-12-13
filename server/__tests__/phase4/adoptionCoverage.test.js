import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach,it,expect } from 'vitest';
import { readyLifecycle } from '../fixtures/lifecycleCampaign.js';
import { captureSnapshot } from '../../services/campaignMigration/snapshot.js';
import { createAcceptanceCoordinator } from '../../services/acceptanceCoordinator.js';
import { maintainLegacyArchive } from '../../services/legacyArchiveMaintenance.js';
import { openLiveCampaignDb } from '../../db/liveCampaignDb.js';
import { importCanonicalSnapshot } from '../../services/canonicalAdoption/import.js';
import { verifyCanonicalSnapshot } from '../../services/canonicalAdoption/verify.js';
import { CoreSplitRepository } from '../../repositories/live/CoreSplitRepository.js';
import { enemySourceDisposition } from '../../services/canonicalAdoption/source.js';
import { LiveProjectionRepository } from '../../repositories/live/LiveProjectionRepository.js';
import { assertLegacyRemainder } from '../../services/canonicalAuthority/remainderFields.js';
import { HostStateRepository } from '../../repositories/live/HostStateRepository.js';

const roots=[],handles=[];
afterEach(()=>{ for (const db of handles.splice(0)) if (db.open) db.close(); for (const root of roots.splice(0)) { if (path.dirname(path.resolve(root))!==path.resolve(os.tmpdir()) || !path.basename(root).startsWith('phase4-coverage-')) throw new Error('unsafe-test-cleanup'); fs.rmSync(root,{ recursive:true,force:true }); } });
async function fixture() {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'phase4-coverage-')); roots.push(root);
    const dataRoot=path.join(root,'data'),directory=path.join(dataRoot,'campaigns'),f=await readyLifecycle(directory,'source','Original 雪.');
    const options={ directory,authorityDirectory:path.join(dataRoot,'authority') },coordinator=createAcceptanceCoordinator(options);
    async function accept() {
        const prepared=await coordinator.preflight(f.id,f.candidate,f.view.saveToken.storageToken),result=await coordinator.commit(f.id,{ ticketId:prepared.ticketId,command:prepared.command,bundle:{ groups:['stakes','prologue','pressure','location','agency','repression','bookkeeping','travel','compute'] } });
        await coordinator.acknowledge(f.id,result.logicalKey,result.outcome.head); return result;
    }
    function capture() {
        captureSnapshot({ dataRoot,artifactRoot:path.join(root,'artifacts'),campaign:f.id,artifactKey:'one',descriptorRoots:[path.resolve('public/bundled-mods')] });
        const snapshot=path.join(root,'artifacts/one/snapshot'),db=openLiveCampaignDb({ file:path.join(root,'candidate.sqlite'),mode:'create-candidate' }); handles.push(db);
        const imported=importCanonicalSnapshot({ db,snapshot }); return { db,snapshot,imported };
    }
    return { ...f,root,dataRoot,directory,options,accept,capture };
}
it('retains every intermediate maintained revision, immutable original action, receipts, and exact historical messages',async()=>{
    const f=await fixture(); await f.accept();
    for (const [before,after] of [['Original 雪.','Middle 雪.'],['Middle 雪.','Original 雪.'],['Original 雪.','Final 雪.']]) maintainLegacyArchive(f.directory,f.id,[{ target:'archive',after:Buffer.from(f.read('.archive.md').toString('utf8').replace(before,after)) }]);
    const before=f.read('.state.json'),{ db,snapshot,imported }=f.capture();
    expect(verifyCanonicalSnapshot({ db,snapshot,remainders:imported.remainders })).toMatchObject({ status:'verified' });
    expect(db.prepare('SELECT text FROM turn_revisions ORDER BY created_commit').all().map(row=>row.text)).toEqual(['Original 雪.','Middle 雪.','Original 雪.','Final 雪.']);
    expect(db.prepare('SELECT count(*) n FROM legacy_history_receipts').get().n).toBe(4);
    expect(db.prepare('SELECT count(*) n FROM accepted_message_links').get().n).toBe(2);
    expect(imported.remainders.state.messages.every(message=>!Object.hasOwn(message,'content'))).toBe(true);
    expect(new CoreSplitRepository(db,imported.campaign).join(imported.remainders).state).toEqual(JSON.parse(before));
    expect(new LiveProjectionRepository(db,imported.campaign).project(imported.remainders,{ messageOffset:1,messageLimit:1 }).state.messages).toMatchObject([{ id:'assistant',role:'assistant',content:'Final 雪.',sceneId:'001' }]);
    expect(f.read('.state.json')).toEqual(before);
});
it('retains a removed accepted scene as a tombstone without making its prose active',async()=>{
    const f=await fixture(); await f.accept();
    maintainLegacyArchive(f.directory,f.id,[{ target:'archive',after:null },{ target:'index',after:Buffer.from('[]') }]);
    const { db,snapshot,imported }=f.capture();
    expect(verifyCanonicalSnapshot({ db,snapshot,remainders:imported.remainders })).toMatchObject({ status:'verified' });
    expect(db.prepare('SELECT tombstone FROM turns').get().tombstone).toBe(1);
    expect(db.prepare('SELECT sum(active) n FROM fts_sources').get().n).toBe(0);
    expect(db.prepare('SELECT text FROM turn_revisions').get().text).toBe('Original 雪.');
});
it('retains discarded Continue revisions, lineage, attempt metadata and exact source-visible working messages',async()=>{
    const f=await fixture(),begin=await f.service.transition(f.id,{ action:'begin',kind:'continue',profileId:'current',sourceMessageId:'user',assistantMessageId:'assistant',archivedUserText:'Wait.',expectedVersion:f.view.version });
    const finish=await f.service.transition(f.id,{ action:'finish',setId:begin.document.activeSetId,attemptId:begin.attempt.id,status:'aborted',text:'Original 雪. Retained fragment.',expectedVersion:begin.version });
    await f.service.transition(f.id,{ action:'discard',setId:finish.document.activeSetId,expectedVersion:finish.version });
    const state=JSON.parse(f.read('.state.json')); state.messages[1].content='Original 雪. Retained fragment.'; f.write('.state.json',state);
    const { db,snapshot,imported }=f.capture();
    expect(verifyCanonicalSnapshot({ db,snapshot,remainders:imported.remainders })).toMatchObject({ status:'verified' });
    expect(db.prepare("SELECT status FROM draft_attempts ORDER BY ordinal").all().map(row=>row.status)).toEqual(['completed','aborted']);
    expect(db.prepare('SELECT count(*) n FROM working_message_links').get().n).toBe(2);
    expect(new CoreSplitRepository(db,imported.campaign).join(imported.remainders).state).toEqual(state);
});
it('splits only HP current/max while preserving unswitched fields inside the mixed HP object',async()=>{
    const f=await fixture(); await f.accept(); const state=JSON.parse(f.read('.state.json'));
    state.context.playerCharacter={ id:'pc',name:'Player' };
    state.context.characterProfileData={ hp:{ current:8,max:12,displayNote:'Keep this annotation',presentation:{ color:'red' } },mp:3 };
    f.write('.state.json',state); const before=f.read('.state.json'),{ db,snapshot,imported }=f.capture();
    expect(imported.remainders.state.context.characterProfileData.hp).toEqual({ displayNote:'Keep this annotation',presentation:{ color:'red' } });
    expect(()=>assertLegacyRemainder('state',imported.remainders.state)).not.toThrow();
    expect(new CoreSplitRepository(db,imported.campaign).join(imported.remainders).state).toEqual(state);
    expect(new LiveProjectionRepository(db,imported.campaign).project(imported.remainders).state.context.characterProfileData.hp).toEqual(state.context.characterProfileData.hp);
    expect(verifyCanonicalSnapshot({ db,snapshot,remainders:imported.remainders }).status).toBe('verified');
    const incoming=structuredClone(state); incoming.context.characterProfileData.hp={ current:8,max:12,displayNote:'Updated annotation' };
    const planned=new HostStateRepository(db,imported.campaign).prepare({ incoming,previous:state,remainders:imported.remainders });
    expect(planned.operations).toEqual([]);
    expect(planned.after.state.context.characterProfileData.hp).toEqual({ displayNote:'Updated annotation',presentation:{ color:'red' } });
    incoming.context.characterProfileData.hp.current=7;
    expect(new HostStateRepository(db,imported.campaign).prepare({ incoming,previous:state,remainders:imported.remainders }).operations).toMatchObject([{ kind:'health.set',resource:'hp',current:7,maximum:12 }]);
    incoming.context.characterProfileData.hp.current=13;
    expect(()=>new HostStateRepository(db,imported.campaign).prepare({ incoming,previous:state,remainders:imported.remainders })).toThrow('invalid-health-resource');
    for(const field of ['current','max']) {
        const duplicate=structuredClone(imported.remainders); duplicate.state.context.characterProfileData.hp[field]=8;
        expect(()=>assertLegacyRemainder('state',duplicate.state)).toThrow('legacy-effect-overlaps-core');
        expect(verifyCanonicalSnapshot({ db,snapshot,remainders:duplicate }).findings.some(row=>row.code==='remainder-retains-core-field')).toBe(true);
    }
    expect(f.read('.state.json')).toEqual(before);
});
it('detects both lost unswitched data and a duplicate adopted field in a mixed remainder',async()=>{
    const f=await fixture(); await f.accept();
    f.write('.npcs.json',[{ id:'npc',name:'Keeper',aliases:'Host',condition:'healthy',goals:'retain this goal',region:'retain region' }]);
    const { db,snapshot,imported }=f.capture(),lost=structuredClone(imported.remainders); delete lost.npcs[0].goals;
    expect(verifyCanonicalSnapshot({ db,snapshot,remainders:lost }).findings.some(row=>row.code==='source-roundtrip-mismatch')).toBe(true);
    const duplicated=structuredClone(imported.remainders); duplicated.npcs[0].condition='healthy';
    expect(verifyCanonicalSnapshot({ db,snapshot,remainders:duplicated }).findings.some(row=>row.code==='remainder-retains-core-field')).toBe(true);
    db.prepare("INSERT INTO health_resources(campaign,entity,resource,current,maximum) SELECT campaign,id,'barrier',0,0 FROM entities WHERE kind='npc'").run();
    expect(verifyCanonicalSnapshot({ db,snapshot,remainders:imported.remainders }).findings.some(row=>row.code==='health-coverage-mismatch')).toBe(true);
});
for (const [name,patch,code] of [
    ['holder',state=>{ state.context.inventoryItems=[{ id:'coin',name:'Coin',qty:1,holderId:'guessed-owner' }]; },'unreviewed-item-holder-encoding'],
    ['location',state=>{ state.context.playerCharacter={ id:'pc',name:'Player' }; state.context.currentPlaceId='guessed-place'; },'unbound-presence-place'],
    ['health',state=>{ state.context.playerCharacter={ id:'pc',name:'Player' }; state.context.characterProfileData={ hp:{ current:12,max:10 } }; },'invalid-health-resource'],
    ['control',state=>{ state.context.playerCharacter={ id:'pc',name:'Player',isPC:false }; },'conflicting-pc-control'],
    ['unreviewed controller',state=>{ state.context.playerCharacter={ id:'pc',name:'Player',controller:'engine' }; },'unreviewed-actor-control-encoding'],
    ['unreviewed primary control',state=>{ state.context.playerCharacter={ id:'pc',name:'Player',primaryPc:false }; },'unreviewed-actor-control-encoding'],
    ['nonboolean PC marker',state=>{ state.context.playerCharacter={ id:'pc',name:'Player',isPC:'true' }; },'invalid-source-control-marker'],
    ['profile identity',state=>{ state.context.playerCharacter={ id:'pc',name:'Player' }; state.context.characterProfileData={ name:'Different person' }; },'conflicting-player-name-mirror'],
    ['inventory mirror',state=>{ state.context.inventoryItems=[]; state.inventoryItems=[{ id:'coin',name:'Coin',qty:1 }]; },'conflicting-inventory-mirror'],
    ['freeform inventory',state=>{ state.context.inventory='An uncertain collection'; },'unclassified-legacy-inventory-text'],
]) it(`blocks ambiguous ${name} without changing source bytes or leaving a partial adoption`,async()=>{
    const f=await fixture(); await f.accept(); const state=JSON.parse(f.read('.state.json')); patch(state); f.write('.state.json',state);
    const before=new Map(fs.readdirSync(f.directory).map(name=>[name,fs.readFileSync(path.join(f.directory,name))]));
    expect(()=>f.capture()).toThrow(code);
    expect(handles.at(-1).prepare('SELECT count(*) n FROM campaigns').get().n).toBe(0);
    for (const [name,bytes] of before) expect(fs.readFileSync(path.join(f.directory,name))).toEqual(bytes);
});
for(const [family,row] of [
    ['npcs',{ id:'controlled-npc',name:'NPC',controller:'human' }],
    ['locations',{ id:'controlled-place',name:'Place',primaryPc:true }],
    ['mod-enemies-instances',{ id:'controlled-enemy',displayName:'Enemy',currentHp:6,maxHp:10,currentBarrier:0,maxBarrier:0,conditions:[],controller:'human' }],
]) it(`blocks unreviewed ${family} control encodings rather than retaining competing writable control fields`,async()=>{
    const f=await fixture(); await f.accept(); f.write('.'+family+'.json',[row]);
    const before=new Map(fs.readdirSync(f.directory).map(name=>[name,fs.readFileSync(path.join(f.directory,name))]));
    expect(()=>f.capture()).toThrow('unreviewed-actor-control-encoding');
    expect(handles.at(-1).prepare('SELECT count(*) n FROM campaigns').get().n).toBe(0);
    for(const [name,bytes] of before) expect(fs.readFileSync(path.join(f.directory,name))).toEqual(bytes);
});
it('blocks an old PC-in-NPC-ledger layout until the existing legacy normalization path resolves its primary identity',async()=>{
    const f=await fixture(); await f.accept(); f.write('.npcs.json',[{ id:'old-player',name:'Old player',isPC:true }]);
    const before=f.read('.npcs.json'); expect(()=>f.capture()).toThrow('legacy-pc-location-requires-explicit-normalization');
    expect(f.read('.npcs.json')).toEqual(before); expect(handles.at(-1).prepare('SELECT count(*) n FROM campaigns').get().n).toBe(0);
});
it('uses the explicit enemy storage migration receipt to retain stale old files as evidence only',()=>{
    const target={ family:'mod-enemies-instances',presence:'present',path:'campaigns/source.mod-enemies-instances.json',descriptor:{ mod:'enemies',table:'instances',migrateFrom:'.enemy-instances.json',descriptorHash:'descriptor' } },manifest={ sources:[target] };
    const documents=new Map([['enemy-instances',[{ id:'old',displayName:'Old frozen enemy',currentHp:100 }]],['migrations',{ version:1,adopted:{ 'mod.enemies.instances':{ from:'.enemy-instances.json',at:1 } } }]]);
    expect(enemySourceDisposition({ manifest,documents })).toMatchObject({ families:['mod-enemies-instances'],superseded:['enemy-instances'] });
    expect(()=>enemySourceDisposition({ manifest:{ sources:[{ ...target,presence:'missing' }] },documents })).toThrow('missing-adopted-enemy-source');
    documents.delete('migrations');
    expect(()=>enemySourceDisposition({ manifest,documents })).toThrow('retired-enemy-source-requires-explicit-adoption');
});
it('rejects writable duplicates in index annotations and frozen lifecycle evidence',async()=>{
    const f=await fixture(); await f.accept(); const { db,snapshot,imported }=f.capture();
    const duplicate=structuredClone(imported.remainders); duplicate['archive.index'][0].sceneId='001';
    expect(verifyCanonicalSnapshot({ db,snapshot,remainders:duplicate }).findings.some(row=>row.code==='remainder-retains-core-field' && row.locator==='archive.index')).toBe(true);
    const lifecycle=structuredClone(imported.remainders); lifecycle.drafts={ sets:[] };
    expect(verifyCanonicalSnapshot({ db,snapshot,remainders:lifecycle }).findings.some(row=>row.code==='remainder-retains-frozen-lifecycle')).toBe(true);
});
