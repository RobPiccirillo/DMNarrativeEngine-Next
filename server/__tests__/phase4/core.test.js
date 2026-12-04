import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach,describe,expect,it } from 'vitest';
import { openLiveCampaignDb,liveTransaction,liveIntegrity } from '../../db/liveCampaignDb.js';
import { CampaignRepository } from '../../repositories/live/CampaignRepository.js';
import { AuthorityRepository } from '../../repositories/live/AuthorityRepository.js';
import { CanonicalRepository } from '../../repositories/live/CanonicalRepository.js';
import { IdentityRepository } from '../../repositories/live/IdentityRepository.js';
import { HealthRepository } from '../../repositories/live/HealthRepository.js';
import { OutcomeRepository } from '../../repositories/live/OutcomeRepository.js';
import { storyHash,canonical } from '../../repositories/live/value.js';
import { captureSnapshot } from '../../services/campaignMigration/snapshot.js';
import { importCanonicalSnapshot } from '../../services/canonicalAdoption/import.js';
import { verifyCanonicalSnapshot } from '../../services/canonicalAdoption/verify.js';
import { createDraftLifecycleService } from '../../services/draftLifecycleService.js';
import { createAcceptanceCoordinator } from '../../services/acceptanceCoordinator.js';
import { acceptanceCandidate } from '@narrative/engine/contracts/draftLifecycle';
import { maintainLegacyArchive } from '../../services/legacyArchiveMaintenance.js';
import { createStorageCatalog } from '../../services/canonicalAdoption/storageCatalog.js';
import { openCampaignDb } from '../../db/campaignDb.js';
import { ShadowRepository } from '../../repositories/live/ShadowRepository.js';
import { readShadowSource } from '../../services/canonicalAdoption/shadowSource.js';

const roots=[],handles=[];
afterEach(()=>{ for (const db of handles.splice(0)) if (db.open) db.close(); for (const root of roots.splice(0)) { if (path.dirname(path.resolve(root))!==path.resolve(os.tmpdir()) || !path.basename(root).startsWith('phase4-core-')) throw new Error('unsafe-test-cleanup'); fs.rmSync(root,{ recursive:true,force:true }); } });
export function fixture(count=2) {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'phase4-core-')); roots.push(root);
    const dataRoot=path.join(root,'data'),artifactRoot=path.join(root,'artifacts');
    fs.mkdirSync(path.join(dataRoot,'campaigns'),{ recursive:true });
    const write=(suffix,value)=>fs.writeFileSync(path.join(dataRoot,'campaigns/test'+suffix),typeof value==='string'?value:JSON.stringify(value));
    write('.json',{ id:'test',name:'Synthetic' });
    write('.state.json',{ context:{ playerCharacter:{ id:'pc',name:'Player',condition:'healthy' },characterProfileData:{ hp:{ current:12,max:20 },mp:3 },currentPlaceId:'inn',currentFeature:'door',inventoryItems:[{ id:'sword',name:'Sword',qty:1,category:'weapon',equipped:true,notes:'retained' }] },messages:[],onStageNpcIds:['npc'] });
    write('.npcs.json',[{ id:'npc',name:'Keeper',condition:'wounded',goals:['retained'] }]);
    write('.locations.json',[{ id:'inn',name:'Inn',description:'retained' }]);
    write('.archive.index.json',Array.from({ length:count },(_,i)=>({ sceneId:String(i+1).padStart(3,'0') })));
    write('.archive.md',Array.from({ length:count },(_,i)=>`## SCENE ${String(i+1).padStart(3,'0')}\n*synthetic*\n\n**[USER]**\nAction ${i}.\n\n**[GM]**\n  Prose ${i} — 雪. \n\n---\n\n`).join(''));
    return { root,dataRoot,artifactRoot,write };
}
function candidate(root) { const db=openLiveCampaignDb({ file:path.join(root,'candidate.sqlite'),mode:'create-candidate' }); handles.push(db); return db; }
describe('Phase 4 live foundation',()=>{
    it('rejects a retained SQL revision with matching search evidence but no sealed-source history event',()=>{
        const f=fixture(1); captureSnapshot({ ...f,campaign:'test',artifactKey:'one' });
        const snapshot=path.join(f.artifactRoot,'one/snapshot'),db=candidate(f.root),imported=importCanonicalSnapshot({ db,snapshot });
        liveTransaction(db,()=>{
            const allocator=new CampaignRepository(db),revision=allocator.allocate('revision',imported.campaign),turn=db.prepare('SELECT id FROM turns').get().id,sequence=db.prepare('SELECT max(sequence) n FROM commits').get().n,text='Unrecorded retained Story.';
            db.prepare('INSERT INTO turn_revisions(campaign,id,turn_id,text,hash,created_commit,user_text) VALUES (?,?,?,?,?,?,?)').run(imported.campaign,revision,turn,text,storyHash(text),sequence,'Unrecorded action.');
            db.prepare('INSERT INTO turn_revision_lineage VALUES (?,?,?,?,?,?)').run(imported.campaign,revision,null,null,'archive','unrecorded');
            db.prepare('INSERT INTO fts_sources VALUES (?,?,?,?,0)').run(imported.campaign,revision,sequence,storyHash(text));
            db.prepare('INSERT INTO canonical_fts(campaign,revision,text) VALUES (?,?,?)').run(imported.campaign,revision,text);
        });
        const result=verifyCanonicalSnapshot({ db,snapshot,remainders:imported.remainders });
        expect(result.status).toBe('blocked'); expect(result.findings.map(row=>row.code)).toContain('audit-revision-coverage-mismatch');
    });
    it('rejects an empty invented canonical commit even with internally coherent provenance and dirty markers',()=>{
        const f=fixture(1); captureSnapshot({ ...f,campaign:'test',artifactKey:'one' });
        const snapshot=path.join(f.artifactRoot,'one/snapshot'),db=candidate(f.root),imported=importCanonicalSnapshot({ db,snapshot });
        liveTransaction(db,()=>{
            const allocator=new CampaignRepository(db),sequence=allocator.nextCommit(imported.campaign,'import'),provenance=allocator.allocate('evidence',imported.campaign),changes=allocator.allocate('change-set',imported.campaign);
            db.prepare('INSERT INTO provenance VALUES (?,?,?,?,?,?)').run(imported.campaign,provenance,sequence,'import','host.canonical-import',canonical({ manifest:imported.manifest,sourceCommit:sequence }));
            db.prepare('INSERT INTO change_sets VALUES (?,?,?,?,?)').run(imported.campaign,changes,sequence,null,provenance);
            db.prepare('UPDATE dirty_artifacts SET source_commit=?,source_version=?').run(sequence,'head-v1:'+sequence);
        });
        const result=verifyCanonicalSnapshot({ db,snapshot,baselineSnapshot:snapshot,remainders:imported.remainders });
        expect(result.status).toBe('blocked'); expect(result.findings.map(row=>row.code)).toContain('audit-commit-coverage-mismatch');
    });
    it('clears shadow backlog only through independent sealed-source comparison and blocks changed typed fields',()=>{
        const f=fixture(),options={ ...f,campaign:'test',artifactKey:'shadow' };
        captureSnapshot(options);
        const snapshot=path.join(f.artifactRoot,'shadow/snapshot'),db=candidate(f.root),imported=importCanonicalSnapshot({ db,snapshot });
        const shadow=new ShadowRepository(db,imported.campaign),source=readShadowSource(options);
        expect(shadow.observe(source,'initial-import')).toMatchObject({ ready:false,pending:1 });
        expect(shadow.verify({ snapshot,remainders:imported.remainders,source })).toMatchObject({ ready:true,pending:0,verification:{ status:'verified' } });
        db.prepare("UPDATE health_resources SET current=11 WHERE resource='hp'").run();
        expect(shadow.status(source).ready).toBe(false);
        expect(shadow.verify({ snapshot,remainders:imported.remainders,source })).toMatchObject({ ready:false,verification:{ status:'blocked' } });
        db.prepare("UPDATE health_resources SET current=12 WHERE resource='hp'").run();
        expect(shadow.verify({ snapshot,remainders:imported.remainders,source }).ready).toBe(true);
        f.write('.npcs.json',[{ id:'npc',name:'Changed source',condition:'wounded',goals:['retained'] }]);
        const changed=readShadowSource(options);
        expect(shadow.observe(changed,'independent-source-check').ready).toBe(false);
        expect(()=>shadow.verify({ snapshot,remainders:imported.remainders,source:changed })).toThrow('shadow-comparison-source-mismatch');
        expect(db.prepare('SELECT sum(first_write) n FROM domain_authority').get().n).toBe(0);
    });
    it('creates a distinct native role, refuses missing read-only databases, and checks schema without upgrades',()=>{
        const { root }=fixture(0),db=candidate(root);
        expect(db.pragma('application_id',{ simple:true })).toBe(0x444d4e34);
        expect(()=>openLiveCampaignDb({ file:path.join(root,'missing.sqlite'),mode:'inspect-readonly' })).toThrow('adopted-db-missing');
        db.prepare('UPDATE live_schema_migrations SET checksum=?').run('wrong'); db.close();
        expect(()=>openLiveCampaignDb({ file:path.join(root,'candidate.sqlite'),mode:'inspect-readonly' })).toThrow('live-schema-history-mismatch');
    });
    it('cannot open a Phase 2 staging DB as live and leaves staging bytes untouched',()=>{
        const { root }=fixture(0),file=path.join(root,'staging.sqlite'),db=openCampaignDb({ file,mode:'create-staging',binding:{ test:true } });
        db.close(); const before=fs.readFileSync(file);
        expect(()=>openLiveCampaignDb({ file,mode:'inspect-readonly' })).toThrow('wrong-live-role');
        expect(fs.readFileSync(file)).toEqual(before);
    });
    it('rolls back async callbacks, scoped identities and incoherent controls',()=>{
        const { root }=fixture(0),db=candidate(root),repo=new CampaignRepository(db);
        const campaign=repo.initialize({ adoptionDigest:'a',incarnation:'i',generation:'g',nonce:'n' });
        expect(()=>liveTransaction(db,()=>{ db.prepare("UPDATE domain_authority SET first_write=1,first_command='x' WHERE domain='inventory'").run(); })).toThrow('incoherent-core-control');
        expect(db.prepare('SELECT sum(first_write) n FROM domain_authority').get().n).toBe(0);
        expect(()=>liveTransaction(db,async()=>{})).toThrow('async-transaction-refused');
        expect(()=>repo.allocate('entity',campaign)).toThrow('identity-allocation-requires-transaction');
        expect(()=>db.prepare("INSERT INTO entities(campaign,id,kind,name) VALUES (?,?,'npc','x')").run(campaign,'arbitrary-legacy-id')).toThrow();
    });
    it('imports sealed bytes into typed fields and independently detects a wrong typed value',()=>{
        const f=fixture(),before=fs.readFileSync(path.join(f.dataRoot,'campaigns/test.state.json'));
        captureSnapshot({ ...f,campaign:'test',artifactKey:'one' });
        const snapshot=path.join(f.artifactRoot,'one/snapshot'),db=candidate(f.root);
        const imported=importCanonicalSnapshot({ db,snapshot });
        const verification=verifyCanonicalSnapshot({ db,snapshot,remainders:imported.remainders });
        expect(verification,JSON.stringify(verification.findings)).toMatchObject({ status:'verified',blockers:0 });
        expect(imported.remainders.npcs[0]).toEqual({ compatibilityRef:'npc',goals:['retained'] });
        expect(imported.remainders.state.context.inventoryRemainders[0]).toEqual({ compatibilityRef:'sword',notes:'retained' });
        expect(fs.readFileSync(path.join(f.dataRoot,'campaigns/test.state.json'))).toEqual(before);
        db.prepare("UPDATE health_resources SET current=11 WHERE resource='hp'").run();
        expect(verifyCanonicalSnapshot({ db,snapshot }).findings.map(row=>row.code)).toContain('pc-health-mismatch');
    });
    it('independently reconciles every critical field family and retains all noncore annotations',()=>{
        const f=fixture();
        f.write('.archive.index.json',[{ sceneId:'001',annotation:'keep index annotation' },{ sceneId:'002',annotation:'keep second annotation' }]);
        captureSnapshot({ ...f,campaign:'test',artifactKey:'one' });
        const snapshot=path.join(f.artifactRoot,'one/snapshot'),db=candidate(f.root),imported=importCanonicalSnapshot({ db,snapshot });
        expect(imported.remainders['archive.index'][0]).toEqual({ compatibilityRef:'001',annotation:'keep index annotation' });
        for (const [sql,code] of [
            ["UPDATE entities SET name='wrong' WHERE kind='npc'",'entity-mismatch'],
            ["UPDATE entity_control SET controller='none' WHERE entity IN (SELECT id FROM entities WHERE kind='pc')",'entity-mismatch'],
            ["UPDATE presence SET feature='wrong' WHERE entity IN (SELECT id FROM entities WHERE kind='pc')",'pc-presence-mismatch'],
            ["UPDATE presence SET on_stage=0 WHERE entity IN (SELECT id FROM entities WHERE kind='npc')",'on-stage-mismatch'],
            ["UPDATE conditions SET value='dead' WHERE entity IN (SELECT id FROM entities WHERE kind='npc')",'condition-mismatch'],
            ["UPDATE items SET label='Wrong'",'item-mismatch'],
            ["UPDATE items SET quantity=2",'item-mismatch'],
            ["UPDATE items SET equipped=0",'item-mismatch'],
            ["UPDATE items SET category='misc'",'item-mismatch'],
            ["UPDATE items SET status='wrong'",'item-mismatch'],
            ["UPDATE items SET compartment='wrong'",'item-mismatch'],
            ["UPDATE item_ownership SET holder=(SELECT id FROM entities WHERE kind='npc')",'item-mismatch'],
            ["DELETE FROM fts_sources WHERE revision IN (SELECT original_revision FROM turns LIMIT 1)",'fts-coverage-mismatch'],
            ["UPDATE provenance SET writer='wrong-importer'",'import-provenance-mismatch'],
            ["UPDATE provenance SET origin='migration'",'import-provenance-mismatch'],
            ["UPDATE provenance SET semantic='{}'",'import-provenance-mismatch'],
            ['DELETE FROM change_sets','commit-audit-closure-mismatch'],
            ["INSERT INTO change_set_records SELECT campaign,id,'narrative-evidence','unexpected','wrong-version','unexpected' FROM change_sets LIMIT 1",'change-record-coverage-mismatch'],
            ["UPDATE dirty_artifacts SET source_version='wrong-head'",'export-dirty-watermark-mismatch'],
            ['UPDATE fts_sources SET active=0','fts-coverage-mismatch'],
            ["UPDATE canonical_fts SET text='wrong indexed wording'",'fts-text-coverage-mismatch'],
            ['UPDATE commits SET parent=NULL WHERE sequence>1','audit-commit-parent-mismatch'],
        ]) {
            let codes;
            try { db.transaction(()=>{ db.exec(sql); codes=verifyCanonicalSnapshot({ db,snapshot,remainders:imported.remainders }).findings.map(row=>row.code); throw new Error('rollback-test-change'); })(); } catch(error) { if (error.message!=='rollback-test-change') throw error; }
            expect(codes).toContain(code);
        }
        expect(verifyCanonicalSnapshot({ db,snapshot,remainders:imported.remainders }).status).toBe('verified');
    });
    it('reconciles committed fictional provenance independently of operational control verification evidence',()=>{
        const f=fixture(); captureSnapshot({ ...f,campaign:'test',artifactKey:'one' });
        const snapshot=path.join(f.artifactRoot,'one/snapshot'),db=candidate(f.root),imported=importCanonicalSnapshot({ db,snapshot });
        const proof=verifyCanonicalSnapshot({ db,snapshot,remainders:imported.remainders });
        liveTransaction(db,()=>new AuthorityRepository(db,imported.campaign).transition('verify',{ sourceDigest:proof.manifest,proofDigest:proof.semanticDigest }));
        expect(verifyCanonicalSnapshot({ db,snapshot,remainders:imported.remainders }).status).toBe('verified');
        db.prepare("UPDATE provenance SET writer='forged-control-writer' WHERE commit_sequence IS NULL").run();
        expect(verifyCanonicalSnapshot({ db,snapshot,remainders:imported.remainders }).findings.map(row=>row.code)).toContain('control-provenance-mismatch');
    });
    it('imports pre-Phase-3 scene-stamped exchange ownership without guessing from names or prose',()=>{
        const f=fixture(1),state=JSON.parse(fs.readFileSync(path.join(f.dataRoot,'campaigns/test.state.json')));
        state.messages=[{ id:'old-user',role:'user',content:'Action 0.',timestamp:1 },{ id:'old-assistant',role:'assistant',content:'  Prose 0 — 雪. ',sceneId:'001',timestamp:2 }];
        f.write('.state.json',state); captureSnapshot({ ...f,campaign:'test',artifactKey:'one' });
        const snapshot=path.join(f.artifactRoot,'one/snapshot'),db=candidate(f.root),imported=importCanonicalSnapshot({ db,snapshot });
        expect(verifyCanonicalSnapshot({ db,snapshot,remainders:imported.remainders }).status).toBe('verified');
        expect(db.prepare('SELECT count(*) n FROM accepted_message_links').get().n).toBe(2);
        expect(imported.remainders.state.messages).toEqual([{ compatibilityRef:'old-user',timestamp:1 },{ compatibilityRef:'old-assistant',timestamp:2 }]);
    });
    it('blocks ambiguous identity and invalid health without creating canonical rows',()=>{
        const f=fixture(0); f.write('.npcs.json',[{ id:'pc',name:'Player' }]);
        captureSnapshot({ ...f,campaign:'test',artifactKey:'one' });
        const db=candidate(f.root);
        expect(()=>importCanonicalSnapshot({ db,snapshot:path.join(f.artifactRoot,'one/snapshot') })).toThrow('ambiguous-pc-npc-binding');
        expect(db.prepare('SELECT count(*) n FROM campaigns').get().n).toBe(0);
    });
    it('preserves actual alias strings and splits enemy HP/barrier from tactical data',()=>{
        const f=fixture(0); f.write('.npcs.json',[{ id:'npc',name:'Keeper',aliases:'Keeper, Host',condition:'wounded',goals:['retained'] }]);
        f.write('.mod-enemies-instances.json',[{ id:'enemy',displayName:'Wolf #1',currentHp:5,maxHp:8,currentBarrier:2,maxBarrier:2,conditions:['stunned'],templateId:'wolf',initiative:7 }]);
        captureSnapshot({ ...f,campaign:'test',artifactKey:'one',descriptorRoots:[path.resolve('public/bundled-mods')] });
        const snapshot=path.join(f.artifactRoot,'one/snapshot'),db=candidateDb(f.root),imported=importCanonicalSnapshot({ db,snapshot });
        expect(verifyCanonicalSnapshot({ db,snapshot,remainders:imported.remainders })).toMatchObject({ status:'verified' });
        expect(imported.remainders['mod-enemies-instances'][0]).toEqual({ compatibilityRef:'enemy',templateId:'wolf',initiative:7 });
        expect(db.prepare("SELECT name FROM entities WHERE kind='enemy'").get().name).toBe('Wolf #1');
    });
    it('does not fabricate a PC for an explicit campaign inventory collection',()=>{
        const f=fixture(0); f.write('.state.json',{ context:{ inventoryItems:[{ id:'coin',name:'Coin',qty:2 }] },messages:[] });
        captureSnapshot({ ...f,campaign:'test',artifactKey:'one' });
        const snapshot=path.join(f.artifactRoot,'one/snapshot'),db=candidateDb(f.root),imported=importCanonicalSnapshot({ db,snapshot });
        expect(verifyCanonicalSnapshot({ db,snapshot,remainders:imported.remainders })).toMatchObject({ status:'verified' });
        expect(db.prepare('SELECT holder_kind FROM item_ownership').get().holder_kind).toBe('campaign-container');
        expect(db.prepare("SELECT count(*) n FROM entities WHERE kind='pc'").get().n).toBe(0);
    });
    it('blocks structured diagnostic content before allocating a canonical campaign',()=>{
        const f=fixture(0); f.write('.state.json',{ context:{},messages:[{ id:'a',role:'assistant',content:'Visible synthetic story.',reasoning:'synthetic diagnostic canary' }] });
        captureSnapshot({ ...f,campaign:'test',artifactKey:'one' });
        const db=candidateDb(f.root);
        expect(()=>importCanonicalSnapshot({ db,snapshot:path.join(f.artifactRoot,'one/snapshot') })).toThrow('prohibited-canonical-diagnostic-source');
        expect(db.prepare('SELECT count(*) n FROM campaigns').get().n).toBe(0);
    });
    it('pages narrative by indexed accepted order and preserves versioned Story hashes',()=>{
        const { root }=fixture(0),db=candidate(root),allocator=new CampaignRepository(db),campaign=allocator.initialize({ adoptionDigest:'a',incarnation:'i',generation:'g',nonce:'n' }),repo=new CanonicalRepository(db,campaign,allocator);
        liveTransaction(db,()=>{ for (let i=0;i<3;i++) repo.append({ userText:'u',text:'  雪\n',hash:storyHash('  雪\n'),sequence:allocator.nextCommit(campaign,'import') }); });
        expect(repo.page({ limit:2 }).rows).toHaveLength(2);
        expect(repo.page({ after:2,limit:2 }).rows).toHaveLength(1);
        expect(()=>repo.page({ expectedHead:'head-v1:0' })).toThrow('stale-cursor');
        expect(()=>db.prepare('UPDATE turn_revisions SET text=?').run('replacement')).toThrow('immutable-revision');
        liveIntegrity(db);
    });
    it('recovers exact historical outcomes before routing metadata and rejects changed semantics',()=>{
        const { root }=fixture(0),db=candidate(root),allocator=new CampaignRepository(db),campaign=allocator.initialize({ adoptionDigest:'a',incarnation:'i',generation:'g',nonce:'n' }),outcomes=new OutcomeRepository(db,campaign);
        let id; liveTransaction(db,()=>{ id=allocator.allocate('command',campaign); });
        const command={ campaignId:campaign,commandId:id,domainId:'inventory',kind:'inventory.consume',provenance:{ origin:'current-user-action' },expectedOwner:'sqlite.inventory',expectedFormatEpoch:2,expectedVersion:{ mode:'exact',version:'v1' },idempotency:{ mode:'caller-key',key:'once' },payload:{ quantity:1 } };
        liveTransaction(db,()=>outcomes.record(command,{ item:'original' },'v2'));
        expect(outcomes.find({ ...command,expectedOwner:'legacy-runtime',expectedFormatEpoch:99 })).toMatchObject({ status:'duplicate',value:{ item:'original' },version:'v2' });
        expect(()=>outcomes.find({ ...command,payload:{ quantity:2 } })).toThrow('idempotency-key-reused');
    });
    it('enforces unique primary player and finite health resource bounds',()=>{
        const { root }=fixture(0),db=candidate(root),allocator=new CampaignRepository(db),campaign=allocator.initialize({ adoptionDigest:'a',incarnation:'i',generation:'g',nonce:'n' }),identity=new IdentityRepository(db,campaign,allocator),health=new HealthRepository(db,campaign);
        liveTransaction(db,()=>{ const id=identity.create({ kind:'pc',name:'P',controller:'human',primaryPc:true }); expect(()=>health.put({ entity:id,resource:'hp',current:Infinity,maximum:20 })).toThrow('invalid-health-resource'); expect(()=>identity.create({ kind:'pc',name:'P2',controller:'human',primaryPc:true })).toThrow(); });
    });
    it('imports real completed P3 receipts, exact original revisions and maintained current prose',async()=>{
        const f=fixture(0),state={ context:{},messages:[{ id:'u',role:'user',content:'Wait.',timestamp:1 },{ id:'a',role:'assistant',content:'Story.',timestamp:2 }] };
        f.write('.state.json',state);
        const options={ directory:path.join(f.dataRoot,'campaigns'),authorityDirectory:path.join(f.dataRoot,'authority') },lifecycle=createDraftLifecycleService(options);
        const begun=await lifecycle.transition('test',{ action:'begin',kind:'initial',profileId:'current',sourceMessageId:'u',assistantMessageId:'a',archivedUserText:'Wait.' });
        const finished=await lifecycle.transition('test',{ action:'finish',setId:begun.document.sets[0].id,attemptId:begun.attempt.id,status:'completed',text:'Story.',expectedVersion:begun.version });
        const candidate=acceptanceCandidate(finished.document.sets[0],'Story.'),coordinator=createAcceptanceCoordinator(options);
        const preflight=await coordinator.preflight('test',candidate,finished.saveToken.storageToken);
        const result=await coordinator.commit('test',{ ticketId:preflight.ticketId,command:preflight.command,bundle:{ groups:['stakes','prologue','pressure','location','agency','repression','bookkeeping','travel','compute'] } });
        await coordinator.acknowledge('test',result.logicalKey,result.outcome.head);
        const archive=fs.readFileSync(path.join(options.directory,'test.archive.md'),'utf8');
        maintainLegacyArchive(options.directory,'test',[{ target:'archive',after:Buffer.from(archive.replace('Story.','Maintained Story.')) }]);
        captureSnapshot({ ...f,campaign:'test',artifactKey:'one' });
        const snapshot=path.join(f.artifactRoot,'one/snapshot'),db=candidateDb(f.root);
        const imported=importCanonicalSnapshot({ db,snapshot });
        expect(verifyCanonicalSnapshot({ db,snapshot,remainders:imported.remainders })).toMatchObject({ status:'verified',blockers:0 });
        expect(db.prepare('SELECT count(*) n FROM turn_revisions').get().n).toBe(2);
        expect(db.prepare('SELECT semantic_format FROM command_outcomes').get().semantic_format).toBe('legacy-story-accept-v1');
    });
    it('fails closed on adopted catalog/portable/database loss and retains deleted incarnations',()=>{
        const f=fixture(0),catalog=createStorageCatalog(f.dataRoot),legacy=catalog.classifyLegacy('test');
        expect(catalog.inspect('test').status).toBe('legacy');
        const db=candidateDb(f.root),repo=new CampaignRepository(db),campaign=repo.initialize({ adoptionDigest:'a',incarnation:legacy.incarnation,generation:'g',nonce:'n' });
        const current=catalog.read();
        catalog.replace(current.version,entries=>entries.map(row=>({ ...row,phase:'adopting',campaignId:campaign,rootKey:'opaque',generation:'g',adoptionDigest:'a' })));
        expect(()=>catalog.inspect('test')).toThrow('adopted-portable-binding-mismatch');
        fs.mkdirSync(path.join(f.dataRoot,'live-campaigns','opaque'),{ recursive:true });
        fs.unlinkSync(path.join(f.dataRoot,'authority','storage-bindings.json'));
        expect(()=>catalog.read()).toThrow('missing-adopted-catalog');
    });
});
const candidateDb=candidate;

it('adopts only an exact first-party structured inventory display as a readonly projection with immutable mirror evidence',()=>{
    const f=fixture(1),file=path.join(f.dataRoot,'campaigns/test.state.json'),state=JSON.parse(fs.readFileSync(file)); state.context.inventory='- Sword'; fs.writeFileSync(file,JSON.stringify(state));
    captureSnapshot({ ...f,campaign:'test',artifactKey:'inventory' }); const snapshot=path.join(f.artifactRoot,'inventory/snapshot'),db=candidate(f.root),imported=importCanonicalSnapshot({ db,snapshot });
    const result=verifyCanonicalSnapshot({ db,snapshot,remainders:imported.remainders }); expect(result.findings).toEqual([]); expect(imported.remainders.state.context).not.toHaveProperty('inventory');
    expect(JSON.parse(db.prepare("SELECT evidence FROM adoption_decisions WHERE id='inventory-lines-projection'").get().evidence).policy).toBe('exact-first-party-inventory-lines-v1');
    const invalid=fixture(0),other=path.join(invalid.dataRoot,'campaigns/test.state.json'),bad=JSON.parse(fs.readFileSync(other)); bad.context.inventory='- Sword\n- Unstructured treasure'; fs.writeFileSync(other,JSON.stringify(bad));captureSnapshot({ ...invalid,campaign:'test',artifactKey:'bad' });
    expect(()=>importCanonicalSnapshot({ db:candidate(invalid.root),snapshot:path.join(invalid.artifactRoot,'bad/snapshot') })).toThrow('unclassified-legacy-inventory-text');
});
