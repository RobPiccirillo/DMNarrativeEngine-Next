import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach,describe,it,expect } from 'vitest';
import { createStableId } from '@narrative/engine/contracts/identity';
import { openLiveCampaignDb,liveTransaction,runLiveCommand } from '../../db/liveCampaignDb.js';
import { CampaignRepository } from '../../repositories/live/CampaignRepository.js';
import { AuthorityRepository } from '../../repositories/live/AuthorityRepository.js';
import { createMutationService } from '../../services/canonicalAuthority/mutationService.js';
import { backupLiveGeneration,isolatedRestoreLiveBackup,verifyLiveBackup } from '../../services/canonicalAuthority/backup.js';
import { seedAcceptedCandidate } from './acceptanceFixture.js';
import { IdentityRepository } from '../../repositories/live/IdentityRepository.js';
import { createCoreChangeWriter } from '../../repositories/live/CoreChangeRepository.js';

const roots=[],handles=[];
afterEach(()=>{ for (const db of handles.splice(0)) if (db.open) db.close(); for (const root of roots.splice(0)) { if (path.dirname(path.resolve(root))!==path.resolve(os.tmpdir()) || !path.basename(root).startsWith('phase4-transaction-')) throw new Error('unsafe-test-cleanup'); fs.rmSync(root,{ recursive:true,force:true }); } });
function fixture() {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'phase4-transaction-')); roots.push(root);
    const file=path.join(root,'campaign.sqlite'),db=openLiveCampaignDb({ file,mode:'create-candidate' }); handles.push(db);
    const repo=new CampaignRepository(db),campaign=repo.initialize({ adoptionDigest:'digest',incarnation:'incarnation',generation:'generation',nonce:'nonce' }),authority=new AuthorityRepository(db,campaign);
    liveTransaction(db,()=>{ authority.transition('verify',{ sourceDigest:'source',proofDigest:'verify' }); authority.transition('prepare-cutover',{ sourceDigest:'source' }); authority.transition('commit-cutover',{ sourceDigest:'source',nextEpoch:2 }); authority.openReadiness({ status:'verified',artifactDigest:'artifact',controlGeneration:3,head:null }); });
    const binding=repo.binding(),command={ campaignId:campaign,commandId:createStableId({ kind:'command',campaign,namespace:'test',key:'once' }),domainId:'identity-control',kind:'entity.create',provenance:{ origin:'current-user-action',writerId:'host.manual' },expectedOwner:'sqlite.identity',expectedFormatEpoch:2,expectedVersion:{ mode:'create-if-absent' },idempotency:{ mode:'command-id' },payload:{ kind:'entity.create',entityKind:'npc',name:'New NPC',controller:'engine',primaryPc:false } };
    return { root,file,db,repo,campaign,authority,binding,command };
}
describe('one transactional core decision',()=>{
    it('does not lose atomic decision validation when a command scope is nested inside a transaction',()=>{
        const f=fixture(),write=createCoreChangeWriter({ db:f.db,campaign:f.campaign });
        expect(()=>liveTransaction(f.db,()=>runLiveCommand(f.db,f.command,()=>write({ kind:'presence.stage-known' },{ guard:()=>true })))).toThrow('atomic-core-decision-required');
        expect(f.db.prepare('SELECT on_stage_known FROM campaign_storage').get().on_stage_known).toBe(0);
    });
    it('does not permit core autocommit writes merely because a command scope exists',()=>{
        const f=fixture();
        expect(()=>runLiveCommand(f.db,f.command,()=>f.db.prepare('UPDATE campaign_storage SET on_stage_known=1,on_stage_version=1 WHERE campaign=?').run(f.campaign))).toThrow('core-command-transaction-required');
        expect(f.db.prepare('SELECT on_stage_known FROM campaign_storage').get().on_stage_known).toBe(0);
    });
    it('rolls back an outer transaction even when its caller catches a failed core scope',()=>{
        const f=fixture(),write=createCoreChangeWriter({ db:f.db,campaign:f.campaign });
        expect(()=>liveTransaction(f.db,()=>{ try { runLiveCommand(f.db,f.command,()=>write({ kind:'presence.stage-known' },{ guard:()=>true })); } catch { /* Caller cannot turn the rejected scope into a commit. */ } })).toThrow('atomic-core-decision-required');
        expect(f.db.prepare('SELECT on_stage_known FROM campaign_storage').get().on_stage_known).toBe(0);
    });
    it('retains SQL control rows so deleting and recreating them cannot clear the first-write latch',()=>{
        const f=fixture(); createMutationService({ db:f.db,authorize:()=>true }).apply(f.command,f.binding);
        expect(()=>f.db.prepare('DELETE FROM domain_authority WHERE campaign=?').run(f.campaign)).toThrow('retained-core-control');
        expect(()=>f.db.prepare("UPDATE domain_authority SET stage='shadow',owner='legacy-runtime' WHERE campaign=?").run(f.campaign)).toThrow('latched-core-owner-retained');
        expect(f.db.prepare('SELECT count(*) n,sum(first_write) latched FROM domain_authority').get()).toEqual({ n:6,latched:6 });
    });
    it('does not treat a consumed command outcome as permission for another core write',()=>{
        const f=fixture(),service=createMutationService({ db:f.db,authorize:()=>true }); service.apply(f.command,f.binding);
        const write=createCoreChangeWriter({ db:f.db,campaign:f.campaign });
        expect(()=>liveTransaction(f.db,()=>runLiveCommand(f.db,f.command,()=>write({ kind:'presence.stage-known' },{ guard:()=>true })))).toThrow('consumed-command-write-rejected');
        expect(f.db.prepare('SELECT on_stage_known FROM campaign_storage').get().on_stage_known).toBe(0);
        expect(service.apply(f.command,{ nonce:'stale' }).status).toBe('duplicate');
    });
    it('requires an explicit successful field-write guard before touching core data',()=>{
        const f=fixture(),write=createCoreChangeWriter({ db:f.db,campaign:f.campaign }),operation={ kind:'presence.stage-known' };
        expect(()=>write(operation)).toThrow('core-change-guard-required');
        expect(()=>liveTransaction(f.db,()=>write(operation,{}))).toThrow('core-change-guard-required');
        expect(()=>liveTransaction(f.db,()=>write(operation,{ guard:()=>false }))).toThrow('core-change-not-authorized');
        expect(()=>liveTransaction(f.db,()=>write(operation,{ guard:()=>true }))).toThrow('core-command-transaction-required');
        expect(f.db.prepare('SELECT on_stage_known,on_stage_version FROM campaign_storage').get()).toEqual({ on_stage_known:0,on_stage_version:0 });
        expect(f.db.prepare('SELECT count(*) n FROM command_outcomes').get().n).toBe(0);
        expect(f.db.prepare('SELECT sum(first_write) n FROM domain_authority').get().n).toBe(0);
    });
    it('rejects undeclared core payload fields without committing a head, outcome or latch',()=>{
        const f=fixture(),service=createMutationService({ db:f.db,authorize:()=>true });
        expect(()=>service.apply({ ...f.command,payload:{ ...f.command.payload,unapprovedHealth:5 } },f.binding)).toThrow('invalid-critical-operation');
        expect(f.db.prepare('SELECT count(*) n FROM entities').get().n).toBe(0);
        expect(f.db.prepare('SELECT count(*) n FROM commits').get().n).toBe(0);
        expect(f.db.prepare('SELECT count(*) n FROM command_outcomes').get().n).toBe(0);
        expect(f.db.prepare('SELECT sum(first_write) n FROM domain_authority').get().n).toBe(0);
    });
    it('records a checked remainder-only save without latching or advancing the fictional head',()=>{
        const f=fixture(),service=createMutationService({ db:f.db,authorize:()=>true }),command={ ...f.command,kind:'state.save',expectedVersion:{ mode:'exact',version:'state-v1:0:0:0' },payload:{ operations:[],legacySteps:[] } };
        const result=service.apply(command,f.binding);
        expect(result.version).toBe('state-v1:0:0:1');
        expect(f.db.prepare('SELECT count(*) n FROM commits').get().n).toBe(0);
        expect(f.db.prepare('SELECT sum(first_write) n FROM domain_authority').get().n).toBe(0);
        expect(f.db.prepare('SELECT count(*) n FROM command_outcomes').get().n).toBe(1);
        expect(service.apply(command,f.binding).status).toBe('duplicate');
    });
    it('records HP and barrier changes for the same entity in one atomic host save',()=>{
        const f=fixture(),service=createMutationService({ db:f.db,authorize:()=>true }),entity=service.apply({ ...f.command,payload:{ ...f.command.payload,entityKind:'enemy' } },f.binding).value.id;
        const command={ ...f.command,commandId:createStableId({ kind:'command',campaign:f.campaign,namespace:'test',key:'both-resources' }),kind:'state.save',expectedVersion:{ mode:'exact',version:'state-v1:1:0:0' },payload:{ operations:['hp','barrier'].map(resource=>({ kind:'health.set',entity,resource,current:5,maximum:10,expectedVersion:null })),legacySteps:[] } };
        const result=service.apply(command,f.binding);
        expect(f.db.prepare('SELECT record_key FROM change_set_records WHERE change_set=? ORDER BY record_key').all(result.value.changeSet).map(row=>row.record_key)).toEqual([entity+':barrier',entity+':hp']);
        expect(f.db.prepare('SELECT count(*) n FROM health_resources').get().n).toBe(2);
    });
    it('rejects live writes through retained tombstone identities and rejects non-enemy barriers',()=>{
        const f=fixture(),service=createMutationService({ db:f.db,authorize:()=>true }),entity=service.apply(f.command,f.binding).value.id;
        const save=(key,version,operation)=>({ ...f.command,commandId:createStableId({ kind:'command',campaign:f.campaign,namespace:'test',key }),kind:'state.save',expectedVersion:{ mode:'exact',version },payload:{ operations:[operation],legacySteps:[] } });
        expect(()=>service.apply(save('npc-barrier','state-v1:1:0:0',{ kind:'health.set',entity,resource:'barrier',current:1,maximum:1,expectedVersion:null }),f.binding)).toThrow('barrier-requires-enemy');
        service.apply(save('retire','state-v1:1:0:0',{ kind:'entity.retire',entity,expectedVersion:1 }),f.binding);
        for(const [key,operation,error] of [
            ['health',{ kind:'health.set',entity,resource:'hp',current:1,maximum:1,expectedVersion:null },'invalid-health-entity'],
            ['presence',{ kind:'presence.set',entity,place:null,feature:null,onStage:null,expectedVersion:null },'invalid-presence-entity'],
            ['condition',{ kind:'condition.add',entity,code:'legacy-condition',value:'healthy',expectedVersion:null },'invalid-condition-entity'],
            ['identity',{ kind:'entity.update-identity',entity,name:'Resurrected',aliases:[],expectedVersion:2 },'identity-version-conflict'],
            ['item',{ kind:'item.create',label:'Coin',quantity:1,holder:entity,holderKind:'entity' },'invalid-item-holder'],
        ]) expect(()=>service.apply(save(key,'state-v1:2:0:1',operation),f.binding)).toThrow(error);
        expect(f.db.prepare('SELECT count(*) n FROM command_outcomes').get().n).toBe(2);
        expect(f.db.prepare('SELECT tombstone FROM entities WHERE id=?').get(entity).tombstone).toBe(1);
    });
    for (const point of ['begin','validated','head','critical-row','provenance-changes','dirty','outcome','latch','before-commit']) it(`rolls back every first-write fact at ${point}`,()=>{
        const f=fixture(),service=createMutationService({ db:f.db,authorize:()=>true,boundary:actual=>{ if (actual===point) throw new Error('injected'); } });
        expect(()=>service.apply(f.command,f.binding)).toThrow('injected');
        expect(f.db.prepare('SELECT count(*) n FROM entities').get().n).toBe(0);
        expect(f.db.prepare('SELECT count(*) n FROM commits').get().n).toBe(0);
        expect(f.db.prepare('SELECT count(*) n FROM command_outcomes').get().n).toBe(0);
        expect(f.db.prepare('SELECT sum(first_write) n FROM domain_authority').get().n).toBe(0);
        f.db.close();
        const reopened=openLiveCampaignDb({ file:f.file,mode:'open-live',binding:f.binding }); handles.push(reopened);
        expect(reopened.prepare('SELECT count(*) n FROM command_outcomes').get().n).toBe(0);
    });
    it('latches all six domains before response and recovers the original outcome after reopen',()=>{
        const f=fixture(),service=createMutationService({ db:f.db,authorize:()=>true }),original=service.apply(f.command,f.binding);
        expect(original.status).toBe('accepted');
        expect(f.db.prepare('SELECT sum(first_write) n FROM domain_authority').get().n).toBe(6);
        expect(()=>liveTransaction(f.db,()=>f.authority.transition('rollback',{ nextEpoch:3,sourceDigest:'source' }))).toThrow('rollback-prohibited');
        f.db.close();
        const reopened=openLiveCampaignDb({ file:f.file,mode:'open-live',binding:f.binding }); handles.push(reopened);
        const retry=createMutationService({ db:reopened,authorize:()=>{ throw new Error('historical-must-not-dispatch'); } }).apply({ ...f.command,expectedOwner:'legacy-runtime',expectedFormatEpoch:99 },{ nonce:'stale' });
        expect(retry).toMatchObject({ status:'duplicate',value:original.value,version:original.version });
    });
    it('rejects forged metadata and stale unseen commands without latching',()=>{
        const f=fixture();
        expect(()=>createMutationService({ db:f.db }).apply(f.command,f.binding)).toThrow('host-command-not-authorized');
        expect(()=>createMutationService({ db:f.db,authorize:()=>true }).apply(f.command,{ ...f.binding,nonce:'stale' })).toThrow('stale-storage-currentness');
        expect(f.db.prepare('SELECT sum(first_write) n FROM domain_authority').get().n).toBe(0);
    });
    it('rejects a live core repository write outside the host command transaction',()=>{
        const f=fixture(),identity=new IdentityRepository(f.db,f.campaign,f.repo);
        expect(()=>liveTransaction(f.db,()=>identity.create({ kind:'npc',name:'Bypass',controller:'engine' }))).toThrow('core-command-transaction-required');
        expect(f.db.prepare('SELECT count(*) n FROM entities').get().n).toBe(0);
    });
    it('rolls the whole core back prewrite at a higher epoch and retains adopted control',()=>{
        const f=fixture();
        liveTransaction(f.db,()=>f.authority.transition('rollback',{ nextEpoch:3,sourceDigest:'source' }));
        expect(f.authority.rows().every(row=>row.stage==='legacy' && row.epoch===3 && row.owner==='legacy-runtime')).toBe(true);
        expect(f.repo.binding().campaignId).toBe(f.campaign);
    });
    it('backs up WAL natively and actually restores with the original DB unavailable',async()=>{
        const f=fixture(); createMutationService({ db:f.db,authorize:()=>true }).apply(f.command,f.binding);
        const backup=path.join(f.root,'backup');
        const portable={ format:'live-campaign-v1',campaignId:f.campaign,adoptionDigest:f.binding.adoptionDigest,generation:f.binding.generation,incarnation:f.binding.incarnation };
        await backupLiveGeneration({ db:f.db,destination:backup,fence:{ closed:true,campaign:f.campaign,generation:f.binding.generation },members:[{ path:'campaign.json',bytes:Buffer.from(JSON.stringify(portable)) },{ path:'assets-manifest.json',bytes:Buffer.from('[]') },{ path:'evidence/source.json',bytes:Buffer.from('{}') },{ path:'legacy/state.json',bytes:Buffer.from('{}') }] });
        f.db.close(); fs.renameSync(f.file,f.file+'.unavailable');
        const proof=isolatedRestoreLiveBackup({ backup,restoreRoot:path.join(f.root,'isolated'),unavailableRoots:[f.file] });
        expect(proof.status).toBe('verified');
        expect(verifyLiveBackup(path.join(f.root,'isolated')).state.control.every(row=>row.first_write===1)).toBe(true);
    });
    for (const point of ['head','narrative','legacy-obligation','provenance-changes','dirty','outcome','latch','before-commit']) it(`acceptance stays all-or-none at ${point}`,()=>{
        const f=fixture(),command=seedAcceptedCandidate(f.db,f.campaign,f.binding);
        expect(()=>createMutationService({ db:f.db,authorize:()=>true,boundary:actual=>{ if (actual===point) throw new Error('injected'); } }).apply(command,f.binding)).toThrow('injected');
        expect(f.db.prepare('SELECT count(*) n FROM turns').get().n).toBe(0);
        expect(f.db.prepare('SELECT count(*) n FROM fts_sources').get().n).toBe(0);
        expect(f.db.prepare('SELECT count(*) n FROM command_outcomes').get().n).toBe(2);
        expect(f.db.prepare('SELECT sum(first_write) n FROM domain_authority').get().n).toBe(6);
        expect(f.db.prepare('SELECT state FROM draft_sets').get().state).toBe('ready');
    });
    it('commits exact draft acceptance, FTS and outcome while preserving the whole-core latch',()=>{
        const f=fixture(),command=seedAcceptedCandidate(f.db,f.campaign,f.binding),service=createMutationService({ db:f.db,authorize:()=>true });
        const result=service.apply(command,f.binding);
        expect(service.readNarrative().rows[0]).toMatchObject({ text:'  Exact 雪 prose.\n',hash:command.payload.candidate.hash,user_text:'Wait.' });
        expect(f.db.prepare('SELECT sum(first_write) n FROM domain_authority').get().n).toBe(6);
        expect(service.apply(command,f.binding)).toMatchObject({ status:'duplicate',value:result.value });
        expect(f.db.prepare('SELECT count(*) n FROM turns').get().n).toBe(1);
    });
    it('a standalone durable draft write is a first authoritative write',()=>{
        const f=fixture(); seedAcceptedCandidate(f.db,f.campaign,f.binding);
        expect(f.db.prepare('SELECT count(*) n FROM turns').get().n).toBe(0);
        expect(f.db.prepare('SELECT sum(first_write) n FROM domain_authority').get().n).toBe(6);
        expect(f.db.prepare('SELECT DISTINCT first_commit FROM domain_authority').get().first_commit).toBeNull();
        expect(()=>liveTransaction(f.db,()=>f.authority.transition('rollback',{ nextEpoch:3,sourceDigest:'source' }))).toThrow('rollback-prohibited');
    });
    it('uses the returned item row token for the next command and rejects a stale distinct action',()=>{
        const f=fixture(),service=createMutationService({ db:f.db,authorize:()=>true }),holder=service.apply(f.command,f.binding).value.id;
        const next=(key,kind,payload,expectedVersion)=>({ ...f.command,commandId:createStableId({ kind:'command',campaign:f.campaign,namespace:'test',key }),domainId:'inventory',expectedOwner:'sqlite.inventory',kind,payload,expectedVersion,idempotency:{ mode:'caller-key',key } });
        const created=service.apply(next('item','item.create',{ kind:'item.create',label:'Coin',quantity:2,holder,holderKind:'entity' },{ mode:'create-if-absent' }),f.binding);
        const consumed=service.apply(next('consume','inventory.consume',{ kind:'inventory.consume',item:created.value.id,quantity:1,expectedVersion:1 },{ mode:'exact',version:created.version }),f.binding);
        expect(consumed.version).not.toBe(created.version);
        expect(()=>service.apply(next('stale-consume','inventory.consume',{ kind:'inventory.consume',item:created.value.id,quantity:1,expectedVersion:1 },{ mode:'exact',version:created.version }),f.binding)).toThrow('version-conflict');
        expect(f.db.prepare('SELECT quantity,version FROM items').get()).toEqual({ quantity:1,version:2 });
    });
    it('uses distinct resource row versions while preserving exact optimistic preconditions',()=>{
        const f=fixture(),service=createMutationService({ db:f.db,authorize:()=>true }),entity=service.apply(f.command,f.binding).value.id;
        const make=(key,current,expectedVersion,rowVersion)=>({ ...f.command,commandId:createStableId({ kind:'command',campaign:f.campaign,namespace:'test',key }),domainId:'health-conditions',kind:'health.set',expectedOwner:'sqlite.health',idempotency:{ mode:'caller-key',key },expectedVersion,payload:{ kind:'health.set',entity,resource:'hp',current,maximum:10,expectedVersion:rowVersion } });
        const initial=service.apply(make('health',10,{ mode:'create-if-absent' },null),f.binding);
        const damaged=service.apply(make('damage',9,{ mode:'exact',version:initial.version },1),f.binding);
        expect(damaged.version).not.toBe(initial.version);
        expect(f.db.prepare("SELECT current,version FROM health_resources WHERE resource='hp'").get()).toEqual({ current:9,version:2 });
    });
});
