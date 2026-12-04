import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import express from 'express';
import request from 'supertest';
import { afterEach,it,expect } from 'vitest';
import { acquireLease } from '../../lib/dataDirectoryLease.js';
import { createAuthorityRouter } from '../../services/canonicalAuthority/router.js';
import { createCampaignFreeze } from '../../services/canonicalAuthority/campaignFreeze.js';
import { createEmptyCampaignLifecycle } from '../../services/canonicalAuthority/emptyCampaign.js';
import { createRecoveryStatus } from '../../services/canonicalAuthority/recoveryStatus.js';
import { createCanonicalRecoveryRoutes } from '../../routes/canonicalRecovery.js';
import { createStorageCatalog } from '../../services/canonicalAdoption/storageCatalog.js';
import { openLiveCampaignDb } from '../../db/liveCampaignDb.js';
import { canonical,digest,hash } from '../../repositories/live/value.js';

const fixtures=[];
afterEach(()=>{ for(const f of fixtures.splice(0)) {
    f.authority.close(); f.lease.release();
    const parent=path.join(f.root,'authority/empty-campaign-operations/new');
    if(fs.existsSync(parent)) for(const name of fs.readdirSync(parent)) {
        const receipt=JSON.parse(fs.readFileSync(path.join(parent,name,'operation.json'),'utf8'));
        for(const workspace of [receipt.proofWorkspace,...(receipt.recoveryWorkspaces ?? [])].filter(Boolean)) {
            if(path.dirname(path.resolve(workspace))!==path.resolve(os.tmpdir()) || !path.basename(workspace).startsWith('phase4-isolated-proof-')) throw new Error('unsafe-proof-cleanup');
            fs.rmSync(workspace,{ recursive:true,force:true });
        }
    }
    if(path.dirname(path.resolve(f.root))!==path.resolve(os.tmpdir()) || !path.basename(f.root).startsWith('phase4-recovery-status-')) throw new Error('unsafe-recovery-status-cleanup');
    fs.rmSync(f.root,{ recursive:true,force:true });
} });
async function fixture(initialize=true) {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'phase4-recovery-status-')),lease=acquireLease(root,'application-server'),freeze=createCampaignFreeze({ dataRoot:root });
    const authority=createAuthorityRouter({ dataRoot:root,guardWrite:id=>freeze.assertWrite(id),recoveryFence:(id,token)=>freeze.assertFrozen(id,token),admissionFence:id=>freeze.openFence(id) });
    const f={ root,lease,freeze,authority,recovery:createRecoveryStatus({ dataRoot:root,freeze }) }; fixtures.push(f);
    if(initialize) { await createEmptyCampaignLifecycle({ dataRoot:root,lifetimeLease:lease,authority,freeze,enabled:true }).initialize('new',{ requestId:randomUUID(),name:'Recovery fixture' }); authority.close(); }
    return f;
}
function bytes(root) {
    const result=[];
    function walk(directory) { for(const entry of fs.readdirSync(directory,{ withFileTypes:true })) {
        const file=path.join(directory,entry.name); if(entry.isDirectory()) walk(file);
        // Native SQLite may create empty WAL/SHM files even for a read-only
        // connection. Preserve and hash every nonempty WAL; never remove one.
        else if(!file.endsWith('-shm') && (!file.endsWith('-wal') || fs.statSync(file).size>0)) result.push([path.relative(root,file),hash(fs.readFileSync(file))]);
    } }
    walk(root); return result.sort((a,b)=>a[0].localeCompare(b[0]));
}
it('reports the SQL owner and stable operation discovery through a mounted read-only endpoint',async()=>{
    const f=await fixture(),before=bytes(f.root),app=express(); app.use(createCanonicalRecoveryRoutes(f.recovery));
    const first=await request(app).get('/api/campaigns/new/authority/recovery');
    expect(first.status).toBe(200); expect(first.body).toMatchObject({ state:'sqlite-ready',adopted:true,gameplay:'sqlite',control:{ stage:'sqlite',firstWrite:false },blockers:[],automaticRepair:false,legacyFallback:false });
    expect(first.body.operations).toMatchObject([{ kind:'initialization',phase:'ready',resumeRequired:false }]);
    expect((await request(app).get('/api/campaigns/new/authority/recovery')).body).toEqual(first.body); expect(bytes(f.root)).toEqual(before);
    expect((await request(app).get('/api/campaigns/new/authority/recovery?repair=true')).status).toBe(409);
});
it('reports never-adopted legacy without creating a catalog, database, freeze or operation',async()=>{
    const f=await fixture(false),before=bytes(f.root);
    expect(f.recovery.inspect('legacy')).toMatchObject({ state:'never-adopted-legacy',adopted:false,gameplay:'legacy',blockers:[] }); expect(bytes(f.root)).toEqual(before);
});
for(const damage of ['missing-db','corrupt-db','missing-catalog','missing-portable','missing-control','missing-genesis','missing-readiness','nonce-mismatch','unexpected-sidecar']) it(`reports ${damage} recovery-only without creating storage or selecting legacy`,async()=>{
    const f=await fixture(),entry=createStorageCatalog(f.root).inspect('new'),generation=path.dirname(entry.dbFile);
    if(damage==='missing-db') fs.renameSync(entry.dbFile,entry.dbFile+'.unavailable');
    if(damage==='corrupt-db') { fs.renameSync(entry.dbFile,entry.dbFile+'.unavailable'); fs.writeFileSync(entry.dbFile,'malformed database'); }
    if(damage==='missing-catalog') fs.renameSync(path.join(f.root,'authority/storage-bindings.json'),path.join(f.root,'authority/storage-bindings.unavailable'));
    if(damage==='missing-portable') fs.renameSync(path.join(f.root,'live-campaigns',entry.binding.rootKey,'campaign.json'),path.join(f.root,'live-campaigns',entry.binding.rootKey,'campaign.unavailable'));
    if(damage==='missing-control') { const db=new Database(entry.dbFile); db.exec('DROP TABLE domain_authority'); db.close(); }
    if(damage==='missing-genesis') fs.renameSync(path.join(generation,'evidence/genesis.json'),path.join(generation,'evidence/genesis.unavailable'));
    if(damage==='missing-readiness') fs.renameSync(path.join(generation,'evidence/readiness.json'),path.join(generation,'evidence/readiness.unavailable'));
    if(damage==='nonce-mismatch') {
        const file=path.join(f.root,'live-campaigns',entry.binding.rootKey,'campaign.json'),portable=JSON.parse(fs.readFileSync(file,'utf8')); fs.writeFileSync(file,JSON.stringify({ ...portable,nonce:'other' }));
    }
    if(damage==='unexpected-sidecar') fs.writeFileSync(path.join(f.root,'authority/new.authority.json'),'{}');
    const before=bytes(f.root),status=f.recovery.inspect('new');
    expect(status).toMatchObject({ state:'recovery-only',gameplay:'closed',automaticRepair:false,legacyFallback:false }); expect(status.blockers.length).toBeGreaterThan(0); expect(bytes(f.root)).toEqual(before);
    if(damage==='missing-db') expect(fs.existsSync(entry.dbFile)).toBe(false);
});
it('reports unresolved SQL effects without reconciling them or changing the native owner/latch',async()=>{
    const f=await fixture(),entry=createStorageCatalog(f.root).inspect('new'),db=openLiveCampaignDb({ file:entry.dbFile,mode:'open-live',binding:entry.binding });
    db.prepare("INSERT INTO legacy_effect_batches VALUES (?,?,'pending')").run(entry.binding.campaignId,'pending-command'); db.close();
    const before=bytes(f.root),status=f.recovery.inspect('new');
    expect(status).toMatchObject({ state:'operational-recovery-required',gameplay:'closed',unresolved:{ effects:1 },control:{ firstWrite:false,epoch:2 } }); expect(bytes(f.root)).toEqual(before);
});
it('discovers interrupted lifecycle receipts and renewed freeze requirements without returning source payloads',async()=>{
    const f=await fixture(),binding=f.authority.resolve('new').storage; f.authority.close();
    const requestId=randomUUID(),directory=path.join(f.root,'authority/restore-operations/new',requestId); fs.mkdirSync(directory,{ recursive:true });
    const body={ format:'whole-generation-restore-v1',storageKey:'new',requestId,stage:'merge-control',oldBinding:binding,nextBinding:{ ...binding,generation:'pending' } };
    fs.writeFileSync(path.join(directory,'operation.json'),canonical({ ...body,digest:digest(body) }));
    f.freeze.prepare('new'); const restarted=createRecoveryStatus({ dataRoot:f.root,freeze:createCampaignFreeze({ dataRoot:f.root }) }),before=bytes(f.root),status=restarted.inspect('new');
    expect(status.gameplay).toBe('closed'); expect(status.freeze.resumeRequired).toBe(true);
    expect(status.operations.find(row=>row.requestId===requestId)).toEqual({ kind:'restore',requestId,phase:'merge-control',stage:'merge-control',digest:digest(body),incarnation:binding.incarnation,historical:false,resumeRequired:true });
    expect(bytes(f.root)).toEqual(before); expect(JSON.stringify(status)).not.toContain('nextBinding');
});
