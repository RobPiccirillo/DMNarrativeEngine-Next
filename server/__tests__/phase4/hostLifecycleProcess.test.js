import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { afterEach,expect,it } from 'vitest';
import { inspectLease,recoverLease } from '../../lib/dataDirectoryLease.js';
import { createStorageCatalog } from '../../services/canonicalAdoption/storageCatalog.js';
import { openLiveCampaignDb } from '../../db/liveCampaignDb.js';

const roots=[];
afterEach(()=>{
    for(const root of roots.splice(0)) {
        if(path.dirname(root)!==path.resolve(os.tmpdir()) || !path.basename(root).startsWith('phase4-host-process-')) throw new Error('unsafe-process-cleanup');
        for(const directory of ['campaign-operations','restore-operations','rollback-operations','empty-campaign-operations','delete-operations','schema-upgrade-operations'].flatMap(family=>['source','new'].map(id=>path.join(root,'data/authority',family,id)))) {
            if(!fs.existsSync(directory)) continue;
            for(const entry of fs.readdirSync(directory,{ withFileTypes:true })) if(entry.isDirectory() && !entry.isSymbolicLink()) {
                const file=path.join(directory,entry.name,'operation.json'); if(!fs.existsSync(file)) continue;
                const record=JSON.parse(fs.readFileSync(file,'utf8'));
                for(const workspace of [record.cutover?.preProofWorkspace,record.cutover?.cutoverProofWorkspace,record.preWorkspace,record.upgradeWorkspace,record.restoreWorkspace,record.legacyWorkspace,record.proofWorkspace,...(record.recoveryWorkspaces ?? [])].filter(Boolean)) {
                    if(path.dirname(workspace)!==path.resolve(os.tmpdir()) || !path.basename(workspace).startsWith('phase4-isolated-proof-')) throw new Error('unsafe-proof-cleanup');
                    fs.rmSync(workspace,{ recursive:true,force:true });
                }
            }
        }
        fs.rmSync(root,{ recursive:true,force:true });
    }
});
function fixture() {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'phase4-host-process-')); roots.push(root);
    const data=path.join(root,'data'),directory=path.join(data,'campaigns'); fs.mkdirSync(directory,{ recursive:true });
    for(const [suffix,value] of Object.entries({ '.json':{ id:'source',name:'Disposable process fixture' },'.state.json':{ context:{ worldDay:1 },messages:[] },'.npcs.json':[],'.locations.json':[] })) fs.writeFileSync(path.join(directory,'source'+suffix),JSON.stringify(value));
    const source=new Map(fs.readdirSync(directory).map(file=>[file,fs.readFileSync(path.join(directory,file))]));
    function run(action,requestId,killAt) {
        const job=path.join(root,randomUUID()+'.json'); fs.writeFileSync(job,JSON.stringify({ root:data,allowedRoot:root,action,requestId,killAt }));
        return spawnSync(process.execPath,[path.resolve('server/__tests__/phase4/hostLifecycleCrashChild.mjs'),job],{ encoding:'utf8',timeout:60000,windowsHide:true });
    }
    function recover() {
        // Explicit exact-token recovery after spawnSync has reaped the stopped
        // child. Do not delete locks, infer expiry or remove SQLite WAL files.
        for(const [directory,name] of [[data,'.data-directory.lease'],[path.join(data,'authority/campaign-lifecycle/source'),'.operation.lease'],[path.join(data,'authority/campaign-lifecycle/new'),'.operation.lease'],[path.join(data,'authority/campaign-operations/source'),'.operation.lease'],[path.join(data,'authority/restore-operations/source'),'.restore.lease']]) {
            const lease=inspectLease(directory,name); if(lease) recoverLease(directory,lease.token,true,name);
        }
    }
    return { root,data,directory,source,run,recover };
}
for(const [action,point] of [
    ['convert','sql-cutover-returned'],['convert','cutover-generation-published'],['convert','sql-readiness-returned'],['convert','cutover-freeze-released'],
    ['restore','restore-sql-committed'],['restore','restore-generation-backup'],['restore','restore-sql-readiness-returned'],['restore','restore-freeze-released'],
    ['rollback','rollback-sql-committed'],['rollback','rollback-legacy-backup'],['rollback','rollback-sql-readiness-returned'],['rollback','rollback-freeze-released'],
    ['upgrade','schema-upgrade-rebind-committed'],['upgrade','schema-upgrade-readiness-committed'],['upgrade','host-schema-upgrade-release-freeze'],['upgrade','schema-upgrade-freeze-released'],
    ['restore-legacy','restore-sql-committed'],['restore-legacy','restore-freeze-released'],
    ['rename','restore-sql-readiness-returned'],['rename','rename-locator-published'],
]) it(`recovers a terminated production host ${action} at ${point} through exact-token lease recovery and a fresh process`,()=>{
    const f=fixture();
    if(action!=='convert') { const initialized=f.run('convert',randomUUID()); expect(initialized.status,initialized.stderr).toBe(0); }
    if(action==='restore-legacy') { const rolled=f.run('rollback',randomUUID()); expect(rolled.status,rolled.stderr).toBe(0); }
    const requestId=randomUUID(),stopped=f.run(action,requestId,point); expect(stopped.status,stopped.stderr).toBe(71);
    expect(inspectLease(f.data)).not.toBeNull(); f.recover();
    const resumed=f.run('resume-'+action,requestId); expect(resumed.status,resumed.stderr).toBe(0);
    const result=JSON.parse(resumed.stdout); expect(result).toMatchObject({ phase:'ready',authority:{ stage:['rollback','restore-legacy'].includes(action)?'legacy':'sqlite',gate:'ready',firstWrite:false } });
    const entry=createStorageCatalog(f.data).inspect(action==='rename'?'renamed':'source'),db=openLiveCampaignDb({ file:entry.dbFile,mode:'inspect-readonly' });
    try {
        expect(db.prepare("SELECT count(*) n FROM core_transitions WHERE action='commit-cutover'").get().n).toBe(1);
        expect(db.prepare("SELECT count(*) n FROM core_transitions WHERE action='snapshot-restore'").get().n).toBe(Number(action.startsWith('restore') || action==='rename'));
        expect(db.prepare("SELECT count(*) n FROM core_transitions WHERE action='rollback'").get().n).toBe(Number(['rollback','restore-legacy'].includes(action)));
        expect(db.prepare('SELECT sum(first_write) n FROM domain_authority').get().n).toBe(0);
    } finally { db.close(); }
    for(const [file,bytes] of f.source) expect(fs.readFileSync(path.join(f.directory,file))).toEqual(bytes);
},90000);

for(const point of ['retained-shadow-intent','retained-shadow-captured','retained-shadow-sql-returned','retained-shadow-compared','retained-shadow-freeze-released']) it(`recovers retained legacy re-shadow after actual host termination at ${point}`,()=>{
    const f=fixture();
    for(const action of ['convert','rollback']) { const initialized=f.run(action,randomUUID()); expect(initialized.status,initialized.stderr).toBe(0); }
    const previous=createStorageCatalog(f.data).inspect('source').binding,requestId=randomUUID();
    const stopped=f.run('reshadow',requestId,point); expect(stopped.status,stopped.stderr).toBe(71); f.recover();
    if(point==='retained-shadow-captured') {
        const stoppedAgain=f.run('resume-reshadow',requestId,'retained-shadow-resume-intent');
        expect(stoppedAgain.status,stoppedAgain.stderr).toBe(71); f.recover();
    }
    const resumed=f.run('resume-reshadow',requestId); expect(resumed.status,resumed.stderr).toBe(0);
    expect(JSON.parse(resumed.stdout)).toMatchObject({ phase:'published',authority:{ stage:'shadow',gate:'candidate',legacyAdapter:true,firstWrite:false,epoch:3 } });
    const entry=createStorageCatalog(f.data).inspect('source'); expect(entry.binding).toEqual(previous);
    const db=openLiveCampaignDb({ file:entry.dbFile,mode:'inspect-readonly' });
    try {
        expect(db.prepare("SELECT count(*) n FROM core_transitions WHERE action='begin-shadow'").get().n).toBe(1);
        expect(db.prepare("SELECT count(*) n FROM core_transitions WHERE action='rollback'").get().n).toBe(1);
        expect(db.prepare('SELECT sum(first_write) n FROM domain_authority').get().n).toBe(0);
        expect(db.prepare('SELECT count(*) n FROM legacy_owner_anchors').get().n).toBe(1);
    } finally { db.close(); }
    for(const [file,bytes] of f.source) expect(fs.readFileSync(path.join(f.directory,file))).toEqual(bytes);
},90000);

for(const point of ['delete-catalog-fenced','delete-root-quarantined','delete-source-quarantined:source.json','delete-tombstone-published','delete-freeze-released']) it(`recovers adopted deletion after actual host termination at ${point}`,()=>{
    const f=fixture(),initialized=f.run('convert',randomUUID()); expect(initialized.status,initialized.stderr).toBe(0);
    const previous=createStorageCatalog(f.data).inspect('source').binding,requestId=randomUUID(),stopped=f.run('delete',requestId,point);
    expect(stopped.status,stopped.stderr).toBe(71); f.recover();
    if(point==='delete-root-quarantined') { const stoppedAgain=f.run('resume-delete',requestId,'delete-resume-intent'); expect(stoppedAgain.status,stoppedAgain.stderr).toBe(71); f.recover(); }
    const resumed=f.run('resume-delete',requestId); expect(resumed.status,resumed.stderr).toBe(0);
    expect(JSON.parse(resumed.stdout)).toMatchObject({ phase:'deleted',authority:{ selection:'closed',incarnation:previous.incarnation } });
    const entry=createStorageCatalog(f.data).inspect('source'); expect(entry).toMatchObject({ status:'closed',binding:{ phase:'deleted',campaignId:previous.campaignId } });
    const retained=path.join(f.data,...entry.binding.quarantine.split('/'));
    const db=openLiveCampaignDb({ file:path.join(retained,'root/generations',previous.generation,'campaign.sqlite'),mode:'inspect-readonly' });
    try { expect(db.prepare('SELECT id FROM campaigns').get().id).toBe(previous.campaignId); expect(db.prepare('SELECT sum(first_write) n FROM domain_authority').get().n).toBe(0); } finally { db.close(); }
    for(const [file,bytes] of f.source) { expect(fs.existsSync(path.join(f.directory,file))).toBe(false); expect(fs.readFileSync(path.join(retained,'legacy',file))).toEqual(bytes); }
},90000);

for(const point of ['empty-campaign-intent','empty-campaign-before-genesis-commit','empty-campaign-sql-returned','empty-campaign-freeze-released']) it(`recovers same-key recreation after actual host termination at ${point} without reviving old identity`,()=>{
    const f=fixture(),initialized=f.run('convert',randomUUID()); expect(initialized.status,initialized.stderr).toBe(0);
    const previous=createStorageCatalog(f.data).inspect('source').binding,deleted=f.run('delete',randomUUID()); expect(deleted.status,deleted.stderr).toBe(0);
    const requestId=randomUUID(),stopped=f.run('recreate',requestId,point); expect(stopped.status,stopped.stderr).toBe(71); f.recover();
    const resumed=f.run('resume-recreate',requestId); expect(resumed.status,resumed.stderr).toBe(0);
    const result=JSON.parse(resumed.stdout); expect(result).toMatchObject({ phase:'ready',authority:{ initialization:'new-empty',stage:'sqlite',gate:'ready',firstWrite:false } });
    for(const key of ['campaignId','incarnation','generation','nonce']) expect(result.authority.storage[key]).not.toBe(previous[key]);
    const catalog=createStorageCatalog(f.data),entry=catalog.inspect('source'); expect(catalog.read().tombstones).toMatchObject([{ incarnation:previous.incarnation,campaignId:previous.campaignId,phase:'deleted' }]);
    const db=openLiveCampaignDb({ file:entry.dbFile,mode:'inspect-readonly' });
    try { for(const table of ['turns','command_outcomes','identity_adoptions','adoption_sources']) expect(db.prepare('SELECT count(*) n FROM '+table).get().n).toBe(0); } finally { db.close(); }
},90000);

for(const point of ['empty-campaign-schema-created','empty-campaign-before-genesis-commit','empty-campaign-sql-returned','empty-campaign-readiness-returned','empty-campaign-freeze-released']) it(`recovers direct SQL genesis after actual process termination at ${point} without inventing legacy history`,()=>{
    const f=fixture(),requestId=randomUUID(),stopped=f.run('empty',requestId,point);
    expect(stopped.status,stopped.stderr).toBe(71); expect(inspectLease(f.data)).not.toBeNull(); f.recover();
    const resumed=f.run('resume-empty',requestId); expect(resumed.status,resumed.stderr).toBe(0);
    expect(JSON.parse(resumed.stdout)).toMatchObject({ phase:'ready',authority:{ stage:'sqlite',initialization:'new-empty',firstWrite:false,gate:'ready' } });
    const entry=createStorageCatalog(f.data).inspect('new'),db=openLiveCampaignDb({ file:entry.dbFile,mode:'inspect-readonly' });
    try {
        expect(db.prepare('SELECT count(*) n FROM canonical_genesis').get().n).toBe(1);
        expect(db.prepare('SELECT count(*) n FROM adoption_sources').get().n).toBe(0);
        expect(db.prepare('SELECT count(*) n FROM identity_adoptions').get().n).toBe(0);
        expect(db.prepare("SELECT count(*) n FROM core_transitions WHERE action='commit-cutover'").get().n).toBe(1);
        expect(db.prepare('SELECT sum(first_write) n FROM domain_authority').get().n).toBe(0);
    } finally { db.close(); }
    for(const [file,bytes] of f.source) expect(fs.readFileSync(path.join(f.directory,file))).toEqual(bytes);
},90000);
