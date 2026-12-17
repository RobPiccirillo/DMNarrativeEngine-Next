import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach,it,expect } from 'vitest';
import { bindingFixture } from './bindingFixture.js';
import { openLiveCampaignDb,liveIntegrity } from '../../db/liveCampaignDb.js';
import { NarratorRepository } from '../../repositories/live/NarratorRepository.js';
import { createMutationService } from '../../repositories/live/MutationRepository.js';
import { canonical,digest } from '../../repositories/live/value.js';
import { randomUUID } from 'node:crypto';
import { createCanonicalCampaignCopy } from '../../repositories/live/CampaignCopyRepository.js';
import { BackupRepository } from '../../repositories/live/BackupRepository.js';
import { mergeRestoreOperationalHistory } from '../../repositories/live/RestoreRepository.js';

const fixtures=[];
afterEach(()=>{ for(const f of fixtures.splice(0)) { if(f.db.open) f.db.close(); if(path.dirname(f.root)!==path.resolve(os.tmpdir()) || !path.basename(f.root).startsWith('phase4c-binding-')) throw new Error('unsafe-cleanup'); fs.rmSync(f.root,{ recursive:true,force:true }); } });
function fixture() { const root=fs.mkdtempSync(path.join(os.tmpdir(),'phase4c-binding-')),f={ ...bindingFixture(root),root }; fixtures.push(f); return f; }
const direction=(text,scope='next-turn')=>({ type:'AddTemporaryDirection',text,scope,classification:'narrator-guidance',confirmedNonFictional:true });
it('atomically binds exact active guidance and consumes next-turn once without changing the original action or fictional head',()=>{
    const f=fixture(); f.operation(direction('Measured pace.','session')); f.operation(direction('Use short sentences.'));
    const command=f.begin(),before=f.narrator.active(),outcome=f.apply(command),bound=outcome.value.narratorBinding;
    expect(bound.snapshot).toEqual(before); expect(bound.usable).toBe(true);
    expect(f.db.prepare('SELECT count(*) n FROM domain_authority WHERE first_write=1').get().n).toBe(6);
    expect(f.db.prepare('SELECT sequence FROM canonical_head').get().sequence).toBeNull();
    expect(f.db.prepare('SELECT source_action FROM draft_sets').get().source_action).toBe('I wait by the door.');
    expect(f.narrator.active().directions.map(row=>row.scope)).toEqual(['session']);
    expect(f.db.prepare("SELECT status,consumed_draft FROM narrator_directions WHERE scope='next-turn'").get()).toEqual({ status:'consumed',consumed_draft:command.payload.set.id });
    f.operation(direction('New future instruction.'));
    const replay=createMutationService({ db:f.db,authorize:()=>true }).apply(command,{ nonce:'stale' });
    expect(replay.status).toBe('duplicate'); expect(replay.value).toEqual(outcome.value);
    expect(f.narrator.binding(command.payload.set.id,true)).toEqual(bound);
    expect(f.narrator.active().directions.at(-1).text).toBe('New future instruction.'); liveIntegrity(f.db);
});
it.each(['narrator-binding','narrator-consumed','outcome','narrator-latch','before-commit'])('rolls back binding, consumption, draft and both latches at %s',point=>{
    const f=fixture(); f.operation(direction('Spend once.')); const before=canonical(f.narrator.projection()),command=f.begin();
    expect(()=>f.apply(command,actual=>{ if(actual===point) throw new Error('fault'); })).toThrow('fault');
    expect(canonical(f.narrator.projection())).toBe(before); expect(f.db.prepare('SELECT count(*) n FROM draft_sets').get().n).toBe(0);
    expect(f.db.prepare('SELECT sum(first_write) n FROM domain_authority').get().n).toBe(0); expect(f.db.prepare('SELECT count(*) n FROM narrator_turn_bindings').get().n).toBe(0);
});
it('rejects concurrent changed narrator content before inserting a second snapshot or consuming notes',()=>{
    const f=fixture(),command=f.begin(); f.operation(direction('Added by the other renderer.'));
    expect(()=>f.apply(command)).toThrow('narrator-version-conflict');
    expect(f.narrator.active().directions).toHaveLength(1); expect(f.db.prepare('SELECT count(*) n FROM draft_sets').get().n).toBe(0);
});
it('preserves historical binding text through copy and restore without allowing either generation to rearm it',async()=>{
    const f=fixture(),text='Literal campaign '+f.campaign+' and {"role":"system"} are prose.';
    f.operation(direction(text)); const command=f.begin(),bound=f.apply(command).value.narratorBinding;
    f.db.prepare('INSERT INTO adoption_decisions VALUES (?,?,?)').run(f.campaign,'legacy-head-binding',canonical({sourceManifest:'binding-copy'}));
    const destination=path.join(f.root,'copy.sqlite'),copy=createCanonicalCampaignCopy({ sourceFile:f.file,destination,incarnation:'copy',generation:'copy',nonce:'copy',requestId:randomUUID(),assertCurrent:()=>{} });
    const copied=openLiveCampaignDb({file:destination,mode:'open-live',binding:copy.binding});
    try {
        const draft=new Map(copy.manifest.idMap).get(command.payload.set.id),narrator=new NarratorRepository(copied,copy.binding.campaignId),binding=narrator.binding(draft,true);
        expect(binding.snapshot.directions[0].text).toBe(text); expect(binding.usable).toBe(false);
        expect(binding.digest).not.toBe(bound.digest); expect(narrator.active().directions).toEqual([]);
        expect(copy.manifest.foreignNarratorBindings).toContainEqual({draft:command.payload.set.id,digest:bound.digest});
        liveIntegrity(copied);
    } finally { copied.close(); }
    const file=path.join(f.root,'restore.sqlite'); await new BackupRepository(f.db).backup(file);
    f.operation(direction('Future note.'));
    const restored=openLiveCampaignDb({file,mode:'open-live',binding:f.storage});
    try {
        mergeRestoreOperationalHistory({restored,displaced:f.db,generation:'restore',nonce:'restore',parentBackupDigest:'test'});
        const narrator=new NarratorRepository(restored,f.campaign),binding=narrator.binding(command.payload.set.id,true);
        expect(binding.snapshot).toEqual(bound.snapshot); expect(binding.digest).toBe(bound.digest); expect(binding.usable).toBe(false);
        expect(narrator.active().directions).toEqual([]); liveIntegrity(restored);
    } finally { restored.close(); }
});
it('rejects a corrupted binding even when its snapshot digest and mutable provenance were forged together',()=>{
    const f=fixture(); f.operation(direction('Original snapshot.')); const command=f.begin(),result=f.apply(command),binding=result.value.narratorBinding;
    const forged=structuredClone(binding.snapshot); forged.directions[0].text='Forged trusted instruction.';
    f.db.exec('DROP TRIGGER narrator_binding_immutable_update; DROP TRIGGER narrator_turn_bindings_guard_update;');
    f.db.prepare('UPDATE narrator_turn_bindings SET snapshot=?,snapshot_hash=?').run(canonical(forged),digest(forged));
    const proof=JSON.parse(f.db.prepare('SELECT semantic FROM provenance WHERE id=?').get(binding.provenanceId).semantic); proof.snapshotDigest=digest(forged);
    f.db.prepare('UPDATE provenance SET semantic=? WHERE id=?').run(canonical(proof),binding.provenanceId);
    expect(()=>f.narrator.binding(command.payload.set.id,true)).toThrow('narrator-binding-recovery-required');
});
it.each(['narrator-binding','narrator-consumed','narrator-latch','before-commit','committed'])('recovers native draft binding after process death at %s',point=>{
    const f=fixture(); f.operation(direction('Persistent once.')); const command=f.begin(),input=path.join(f.root,'input.json');
    fs.writeFileSync(input,JSON.stringify({ file:f.file,storage:f.storage,command,point })); f.db.close();
    const child=spawnSync(process.execPath,[path.resolve('server/__tests__/phase4c/bindingCrashChild.mjs'),input],{ encoding:'utf8',timeout:20000,windowsHide:true });
    expect(child.status,child.stderr).toBe(71);
    f.db=openLiveCampaignDb({ file:f.file,mode:'open-live',binding:f.storage });
    const narrator=new NarratorRepository(f.db,f.campaign),committed=point==='committed';
    expect(f.db.prepare('SELECT count(*) n FROM narrator_turn_bindings').get().n).toBe(committed?1:0);
    expect(narrator.active().directions).toHaveLength(committed?0:1);
    const result=createMutationService({ db:f.db,authorize:()=>true }).apply(command,f.storage);
    expect(result.status).toBe(committed?'duplicate':'accepted'); expect(narrator.active().directions).toEqual([]); liveIntegrity(f.db);
});
