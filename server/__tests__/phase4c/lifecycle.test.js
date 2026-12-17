import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import request from 'supertest';
import { afterEach,it,expect } from 'vitest';
import { narratorLifecycleFixture,inspectNarratorLifecycle } from './lifecycleFixture.js';
import { inspectLease,recoverLease } from '../../lib/dataDirectoryLease.js';
import { createLiveBackupCatalog } from '../../services/canonicalAuthority/backupCatalog.js';
import { createStorageCatalog } from '../../services/canonicalAdoption/storageCatalog.js';

const fixtures=[];
afterEach(()=>{for(const f of fixtures.splice(0))f.close();});
async function fixture(boundary,seed=true){const f=await narratorLifecycleFixture(boundary,seed);fixtures.push(f);return f;}
function child(f,job){const file=path.join(f.root,'process-'+randomUUID()+'.json');fs.writeFileSync(file,JSON.stringify({root:f.root,...job}));return spawnSync(process.execPath,[path.resolve('server/__tests__/phase4c/lifecycleProcessChild.mjs'),file],{encoding:'utf8',timeout:90000,windowsHide:true});}
const narratorTables=['narrator_profiles','narrator_scope_state','narrator_directions','narrator_authority'];
const fictionTables=['canonical_head','turns','turn_revisions','entities','entity_control','items','item_ownership','presence','health_resources','conditions'];
function preserved(before,after){for(const table of [...narratorTables,...fictionTables])expect(after[table],table).toEqual(before[table]);for(const row of before.command_outcomes)expect(after.command_outcomes).toContainEqual(row);}

it('C1 preserves all active scope rows, profile, tokens, provenance, replay and accepted bytes through mounted rename and fresh-process reopen',async()=>{
    const f=await fixture(),before=inspectNarratorLifecycle(f.root,'subject'),body={requestId:randomUUID(),freezeToken:f.prepare(),storage:f.storage,newStorageKey:'renamed'};
    const result=await request(f.app).post('/api/campaigns/subject/authority/rename').send(body);
    expect(result.status,JSON.stringify(result.body)).toBe(200);
    const after=inspectNarratorLifecycle(f.root,'renamed');preserved(before,after);
    expect(after.narrator_directions.map(row=>row.status)).toEqual(['active','active','active']);
    expect(result.body.nextStorage.generation).not.toBe(f.storage.generation);expect(result.body.nextStorage.nonce).not.toBe(f.storage.nonce);
    expect((await request(f.app).post('/api/campaigns/subject/authority/rename').send(body)).body).toEqual(result.body);
    f.freeze.register('renamed','renderer');
    const retry=await f.command(null,'renamed',f.storage,f.profile.body);expect(retry.result.body).toMatchObject({status:'duplicate',value:f.profile.result.body.value});
    const stale=await f.command(null,'renamed',f.storage,{...f.profile.body,requestId:randomUUID()});expect(stale.result.status).toBe(409);
    const opened=child(f,{action:'inspect',id:'renamed'});expect(opened.status,opened.stderr).toBe(0);const fresh=JSON.parse(opened.stdout);expect(fresh.status).toBe(200);expect(fresh.view.snapshot.directions).toHaveLength(3);preserved(before,fresh.rows);
},90000);

for(const killAt of ['restore-sql-committed','rename-locator-published'])it(`C1 resumes mounted rename after native process termination at ${killAt} without scope expiry`,async()=>{
    const f=await fixture(),before=inspectNarratorLifecycle(f.root,'subject'),body={requestId:randomUUID(),freezeToken:f.prepare(),storage:f.storage,newStorageKey:'renamed'};
    f.authority.close();f.lease.release();
    const stopped=child(f,{action:'rename',body,killAt});expect(stopped.status,stopped.stderr).toBe(71);
    for(const [directory,name] of [[f.root,'.data-directory.lease'],[path.join(f.root,'authority/campaign-lifecycle/subject'),'.operation.lease']]){const lease=inspectLease(directory,name);if(lease)recoverLease(directory,lease.token,true,name);}
    const resumed=child(f,{action:'rename',body});expect(resumed.status,resumed.stderr).toBe(0);const result=JSON.parse(resumed.stdout);expect(result.operation.stage).toBe('ready');preserved(before,result.rows);
    const opened=child(f,{action:'inspect',id:'renamed'});expect(opened.status,opened.stderr).toBe(0);preserved(before,JSON.parse(opened.stdout).rows);
},120000);

it('C1 genuine mounted restore expires all active scopes, preserves displaced receipts/latch and cannot accept a caller expiration bypass',async()=>{
    const f=await fixture(),before=inspectNarratorLifecycle(f.root,'subject'),backup=await f.work('backup',()=>f.authority.backupCurrent('subject'));
    const later=await f.command({type:'AddTemporaryDirection',text:'Displaced future guidance.',scope:'next-turn',classification:'narrator-guidance',confirmedNonFictional:true});expect(later.result.status).toBe(200);
    const freezeToken=f.prepare();await f.freeze.seal('subject',{token:freezeToken,verifyResolved:()=>f.authority.assertQuiescent('subject')});
    const body={requestId:randomUUID(),freezeToken,storage:f.storage},url=`/api/campaigns/subject/backups/${backup.timestamp}/restore`;
    expect((await request(f.app).post(url).send({...body,lifecycleOperation:{newStorageKey:'bypass'}})).status).toBe(409);
    expect((await request(f.app).post(url).send({...body,newStorageKey:'bypass'})).status).toBe(409);
    const result=await request(f.app).post(url).send(body);expect(result.status,JSON.stringify(result.body)).toBe(200);
    const after=inspectNarratorLifecycle(f.root,'subject');expect(after.narrator_directions).toHaveLength(4);expect(after.narrator_directions.every(row=>row.status==='expired'&&row.terminal_reason==='restore-boundary')).toBe(true);
    expect(after.narrator_authority[0].first_command).toBe(before.narrator_authority[0].first_command);expect(after.narrator_authority[0].first_write).toBe(1);
    for(const table of fictionTables)expect(after[table]).toEqual(before[table]);
    const replay=await f.command(null,'subject',f.storage,later.body);expect(replay.result.body).toMatchObject({status:'duplicate',value:later.result.body.value});
    const fresh=child(f,{action:'inspect',id:'subject'});expect(fresh.status,fresh.stderr).toBe(0);expect(JSON.parse(fresh.stdout).view.snapshot.directions).toEqual([]);
},90000);

it('C1 copy and continuation keep their own inactive-temporary/profile-review policy',async()=>{
    const f=await fixture(),backup=await f.work('backup',()=>f.authority.backupCurrent('subject')),entry=createStorageCatalog(f.root).inspect('subject'),artifact=createLiveBackupCatalog({dataRoot:f.root}).restoreSource(entry.binding,backup.timestamp).directory;
    const target=await fixture(undefined,false);
    for(const mode of ['copy','continuation']){
        const host=mode==='copy'?f:target,id=mode==='copy'?'copied':'subject',response=await request(host.app).post(`/api/campaigns/${id}/authority/${mode}`).send({requestId:randomUUID(),backup:artifact});
        expect(response.status,JSON.stringify(response.body)).toBe(200);expect(host.authority.readNarrator(id).snapshot).toMatchObject({profile:null,directions:[]});expect(host.authority.readNarrator(id).importPreview.text).toBe('Preserved profile.');
    }
    expect(f.authority.readNarrator('subject').snapshot.directions).toHaveLength(3);
},90000);
