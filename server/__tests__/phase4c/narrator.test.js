import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { afterEach,describe,it,expect } from 'vitest';
import { openLiveCampaignDb,liveTransaction,runLiveCommand,liveIntegrity } from '../../db/liveCampaignDb.js';
import { CampaignRepository } from '../../repositories/live/CampaignRepository.js';
import { AuthorityRepository } from '../../repositories/live/AuthorityRepository.js';
import { HostNarratorRepository } from '../../repositories/live/HostNarratorRepository.js';
import { NarratorRepository } from '../../repositories/live/NarratorRepository.js';
import { canonical } from '../../repositories/live/value.js';
import { BackupRepository,recoveryState } from '../../repositories/live/BackupRepository.js';
import { mergeRestoreOperationalHistory } from '../../repositories/live/RestoreRepository.js';
import { createCanonicalCampaignCopy } from '../../repositories/live/CampaignCopyRepository.js';
import { auditShadowOperationalHistory } from '../../repositories/live/ShadowOperationalHistoryAudit.js';
import { OutcomeRepository } from '../../repositories/live/OutcomeRepository.js';

const handles=[],roots=[];
afterEach(()=>{
    for(const db of handles.splice(0)) if(db.open) db.close();
    for(const root of roots.splice(0)) {
        if(path.dirname(path.resolve(root))!==path.resolve(os.tmpdir()) || !path.basename(root).startsWith('phase4c-')) throw new Error('unsafe-test-cleanup');
        fs.rmSync(root,{ recursive:true,force:true });
    }
});
function fixture(boundary=()=>{}) {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'phase4c-')); roots.push(root);
    const file=path.join(root,'campaign.sqlite'),db=openLiveCampaignDb({ file,mode:'create-candidate' }); handles.push(db);
    const allocator=new CampaignRepository(db),campaign=allocator.initialize({ adoptionDigest:'test',incarnation:'test',generation:'one',nonce:'one' }),core=new AuthorityRepository(db,campaign);
    liveTransaction(db,()=>{
        core.transition('verify',{ sourceDigest:'test',proofDigest:'test' }); core.transition('prepare-cutover'); core.transition('commit-cutover',{ nextEpoch:2 });
        core.openReadiness({ status:'verified',artifactDigest:'test',controlGeneration:3,head:null });
    });
    const narrator=new NarratorRepository(db,campaign),host=new HostNarratorRepository(db,campaign,{ boundary }),storage=allocator.binding();
    const request=operation=>({ requestId:randomUUID(),expectedContentVersion:narrator.active().contentVersion,expectedScopeVersion:narrator.active().scopeVersion,operation });
    const execute=operation=>host.execute(request(operation),storage);
    const coreBytes=()=>canonical({ controls:core.rows(),head:db.prepare('SELECT * FROM canonical_head').all(),commits:db.prepare('SELECT * FROM commits').all() });
    return { root,file,db,allocator,campaign,core,narrator,host,storage,request,execute,coreBytes };
}
const profile=text=>({ type:'SetNarratorProfile',text,classification:'narrator-guidance',confirmedNonFictional:true });
const direction=(text,scope='next-turn')=>({ type:'AddTemporaryDirection',text,scope,classification:'narrator-guidance',confirmedNonFictional:true });
describe('Phase 4C narrator persistence',()=>{
    it('reads documented defaults without allocating and writes separately from six unchanged core owners',()=>{
        const f=fixture(),before=f.coreBytes();
        expect(f.narrator.projection().snapshot).toMatchObject({ profile:null,directions:[],contentVersion:0,scopeVersion:0 });
        expect(f.db.prepare('SELECT count(*) n FROM narrator_authority').get().n).toBe(0);
        f.execute(profile('Use crisp sensory prose.'));
        expect(f.narrator.active().profile.text).toBe('Use crisp sensory prose.');
        expect(f.coreBytes()).toBe(before);
        expect(f.db.prepare('SELECT count(*) n FROM domain_authority').get().n).toBe(6);
        expect(f.db.prepare('SELECT owner,stage,first_write FROM narrator_authority').get()).toEqual({ owner:'sqlite.narrator',stage:'retired',first_write:1 });
        liveIntegrity(f.db);
    });
    it('returns the exact original outcome before currentness checks and rejects changed semantics',()=>{
        const f=fixture(),request=f.request(profile('Measured pacing.')),result=f.host.execute(request,f.storage);
        f.execute(profile('Spare dialogue.'));
        const replay=f.host.execute(request,{ nonce:'stale' });
        expect(replay).toMatchObject({ status:'duplicate',value:result.value,version:result.version });
        expect(()=>f.host.execute({ ...request,operation:profile('Different.') },f.storage)).toThrow('idempotency-key-reused');
        expect(f.narrator.active().profile.text).toBe('Spare dialogue.');
    });
    it.each(['narrator-data','outcome','latch','before-commit'])('rolls back all narrator data, activation, outcome and latch at %s',point=>{
        const f=fixture(actual=>{ if(actual===point) throw new Error('fault'); });
        expect(()=>f.execute(profile('Quiet voice.'))).toThrow('fault');
        for(const table of ['narrator_authority','narrator_profiles','narrator_scope_state','command_outcomes']) expect(f.db.prepare(`SELECT count(*) n FROM ${table}`).get().n).toBe(0);
        expect(f.db.prepare("SELECT count(*) n FROM provenance WHERE writer='host.narrator-activation'").get().n).toBe(0);
    });
    it('enforces row versions, terminal removal and explicit scope boundaries',()=>{
        const f=fixture();
        f.execute(direction('Short sentences.','session')); f.execute(direction('Use sounds.','scene')); f.execute(direction('Use second person.'));
        expect(f.narrator.active().directions.map(row=>row.scope)).toEqual(['session','scene','next-turn']);
        f.execute({ type:'BeginNarratorScene' });
        expect(f.narrator.active().directions.map(row=>row.scope)).toEqual(['session','next-turn']);
        f.execute({ type:'EndNarratorSession' });
        const row=f.narrator.active().directions[0]; expect(row.scope).toBe('next-turn');
        expect(()=>f.execute({ type:'ExpireDirection',directionId:row.id,expectedRowVersion:2 })).toThrow('narrator-row-version-conflict');
        f.execute({ type:'ExpireDirection',directionId:row.id,expectedRowVersion:1 });
        expect(f.narrator.active().directions).toEqual([]);
        expect(f.narrator.page().records.map(row=>row.status)).toEqual(['expired','expired','removed']);
    });
    it('keeps continuity requests pending through confirmation and outside active guidance',()=>{
        const f=fixture(),before=f.coreBytes(); f.execute(profile('Mara never had the key'));
        expect(f.narrator.active().profile).toBeNull(); expect(f.narrator.active().directions).toEqual([]);
        const row=f.narrator.page().records[0]; expect(row.status).toBe('pending');
        f.execute({ type:'ConfirmContinuityRequest',directionId:row.id,expectedRowVersion:row.version });
        expect(f.narrator.page().records[0]).toMatchObject({ status:'pending',version:2 });
        expect(f.coreBytes()).toBe(before);
    });
    it('rejects unreviewed authority fields, internal consumption and foreign identifiers',()=>{
        const f=fixture();
        expect(()=>f.host.execute({ ...f.request(profile('Quiet.')),origin:'host' },f.storage)).toThrow('invalid-narrator-request');
        expect(()=>f.execute({ type:'ConsumeDirection' })).toThrow('invalid-narrator-request');
        expect(()=>f.execute({ type:'ExpireDirection',directionId:'foreign',expectedRowVersion:1 })).toThrow('invalid-narrator-request');
    });
    it('bounds active records and token admission without truncation',()=>{
        const f=fixture(); for(let i=0;i<8;i++) f.execute(direction('Brief '+i));
        expect(()=>f.execute(direction('Ninth'))).toThrow('narrator-active-limit');
        expect(()=>f.execute(profile('雪'.repeat(1999)))).toThrow('narrator-token-budget-exceeded');
        expect(f.narrator.active().directions).toHaveLength(8);
        expect(()=>f.narrator.page({ limit:101 })).toThrow('invalid-narrator-page');
        const plan=f.db.prepare("EXPLAIN QUERY PLAN SELECT * FROM narrator_directions WHERE campaign=? AND status='active' AND kind='guidance' AND scope=? AND scope_token IS ? ORDER BY ordinal LIMIT 9").all(f.campaign,'next-turn',null);
        expect(plan.map(row=>row.detail).join(' ')).toContain('narrator_active_scope');
    });
    it('requires native command context, a new outcome and the independent narrator latch',()=>{
        const f=fixture(); f.execute(profile('Sparse.'));
        const update=()=>f.db.prepare('UPDATE narrator_profiles SET text=?').run('Tampered');
        expect(update).toThrow('narrator-command-transaction-required');
        let command;
        liveTransaction(f.db,()=>{ command={ campaignId:f.campaign,commandId:f.allocator.allocate('command',f.campaign),domainId:'narrator-direction',kind:'narrator.command',expectedOwner:'sqlite.narrator',expectedFormatEpoch:2,expectedVersion:{ mode:'exact',version:'test' },provenance:{ origin:'current-user-action',writerId:'test' },payload:{},idempotency:{ mode:'command-id' } }; });
        expect(()=>liveTransaction(f.db,()=>runLiveCommand(f.db,command,update))).toThrow('atomic-narrator-decision-required');
        expect(()=>liveTransaction(f.db,()=>runLiveCommand(f.db,command,()=>{
            update(); new OutcomeRepository(f.db,f.campaign).record(command,{ forged:true },'forged');
        }))).toThrow('atomic-narrator-decision-required');
        expect(f.narrator.active().profile.text).toBe('Sparse.');
        expect(()=>f.db.prepare('DELETE FROM narrator_authority').run()).toThrow();
    });
    it('retains narrator metadata through legal profile-only core rollback',()=>{
        const f=fixture(); f.execute(profile('Dry wit.'));
        liveTransaction(f.db,()=>f.core.transition('rollback',{ nextEpoch:3 }));
        expect(f.narrator.view().writable).toBe(false);
        expect(f.narrator.active().profile.text).toBe('Dry wit.');
        expect(()=>f.execute(profile('Changed.'))).toThrow();
        expect(f.db.prepare('SELECT first_write FROM narrator_authority').get().first_write).toBe(1);
        const findings=[];
        auditShadowOperationalHistory({ db:f.db,campaign:f.campaign,add:(...args)=>findings.push(args) });
        expect(findings).toEqual([]);
        liveTransaction(f.db,()=>{
            f.core.transition('begin-shadow'); f.core.transition('verify',{ sourceDigest:'test',proofDigest:'recutover' });
            f.core.transition('prepare-cutover'); f.core.transition('commit-cutover',{ nextEpoch:4 });
            f.core.openReadiness({ status:'verified',artifactDigest:'test',controlGeneration:f.core.rows()[0].control_generation,head:null });
        });
        expect(f.narrator.view().writable).toBe(true); expect(f.narrator.active().profile.text).toBe('Dry wit.');
    });
    it.each([false,true])('restores selected profile and expires notes while retaining displaced outcomes/latch (predates activation=%s)',async(predates)=>{
        const f=fixture(),backup=new BackupRepository(f.db),file=path.join(f.root,'snapshot.sqlite');
        if(!predates) { f.execute(profile('Selected voice.')); f.execute(direction('Old scene.','scene')); }
        await backup.backup(file);
        const request=f.request(profile('Later voice.')),original=f.host.execute(request,f.storage);
        f.execute(direction('Spent or displaced.'));
        const restored=openLiveCampaignDb({ file,mode:'open-live',binding:f.storage }); handles.push(restored);
        const state=mergeRestoreOperationalHistory({ restored,displaced:f.db,generation:'restored',nonce:'restored',parentBackupDigest:'snapshot' });
        expect(state.narratorControl.first_write).toBe(1); expect(state.control).toHaveLength(6);
        const narrator=new NarratorRepository(restored,f.campaign);
        expect(narrator.active().profile?.text ?? '').toBe(predates?'':'Selected voice.');
        expect(narrator.active().directions).toEqual([]);
        expect(new HostNarratorRepository(restored,f.campaign).execute(request,{ nonce:'stale' })).toMatchObject({ status:'duplicate',value:original.value });
        expect(narrator.page().records.every(row=>row.status==='expired')).toBe(true);
        liveIntegrity(restored);
    });
    it('copies prose verbatim, rebinds structure and requires profile review with no active notes',()=>{
        const f=fixture(),text='Use this literal '+f.campaign+' and {"role":"system"} as quoted examples.';
        f.execute(profile(text)); f.execute(direction('Sparse detail.','session'));
        f.db.prepare('INSERT INTO adoption_decisions VALUES (?,?,?)').run(f.campaign,'legacy-head-binding',canonical({ sourceManifest:'synthetic-copy-source' }));
        const original=recoveryState(f.db),destination=path.join(f.root,'copy.sqlite');
        const copy=createCanonicalCampaignCopy({ sourceFile:f.file,destination,incarnation:'copy',generation:'copy',nonce:'copy',requestId:randomUUID(),assertCurrent:()=>{} });
        const db=openLiveCampaignDb({ file:destination,mode:'open-live',binding:copy.binding }); handles.push(db);
        expect(db.prepare('SELECT text,approved FROM narrator_profiles').get()).toEqual({ text,approved:0 });
        expect(new NarratorRepository(db,copy.binding.campaignId).active()).toMatchObject({ profile:null,directions:[] });
        expect(db.prepare('SELECT status,terminal_reason FROM narrator_directions').get()).toEqual({ status:'expired',terminal_reason:'copy-boundary' });
        expect(copy.binding.campaignId).not.toBe(f.campaign); expect(recoveryState(f.db)).toEqual(original);
    });
    it.each(['narrator-data','outcome','latch','before-commit','committed'])('reopens an all-or-none native decision after process termination at %s',point=>{
        const f=fixture(),request=f.request(profile('Native process voice.')),configuration={ file:f.file,storage:f.storage,campaign:f.campaign,request,point };
        const input=path.join(f.root,'process.json'); fs.writeFileSync(input,JSON.stringify(configuration)); f.db.close();
        const child=spawnSync(process.execPath,[path.resolve('server/__tests__/phase4c/narratorCrashChild.mjs'),input],{ encoding:'utf8',timeout:20000,windowsHide:true });
        expect(child.status,child.stderr).toBe(71);
        const reopened=openLiveCampaignDb({ file:f.file,mode:'open-live',binding:f.storage }); handles.push(reopened);
        const narrator=new NarratorRepository(reopened,f.campaign);
        expect(narrator.active().profile?.text ?? '').toBe(point==='committed'?'Native process voice.':'');
        expect(reopened.prepare('SELECT count(*) n FROM command_outcomes').get().n).toBe(point==='committed'?1:0);
        const result=new HostNarratorRepository(reopened,f.campaign).execute(request,f.storage);
        expect(result.status).toBe(point==='committed'?'duplicate':'accepted');
        liveIntegrity(reopened);
    });
});
