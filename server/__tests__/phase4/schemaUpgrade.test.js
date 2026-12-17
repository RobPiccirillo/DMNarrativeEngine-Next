import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach,it,expect } from 'vitest';
import { createStableId } from '@narrative/engine/contracts/identity';
import { openLiveCampaignDb,liveTransaction } from '../../db/liveCampaignDb.js';
import { CampaignRepository } from '../../repositories/live/CampaignRepository.js';
import { AuthorityRepository } from '../../repositories/live/AuthorityRepository.js';
import { createMutationService } from '../../services/canonicalAuthority/mutationService.js';
import { createSchemaUpgradeCopy,inspectSchemaUpgradeSource } from '../../repositories/live/SchemaUpgradeRepository.js';
import { hash } from '../../repositories/live/value.js';
import { seedAcceptedCandidate } from './acceptanceFixture.js';

const roots=[];
afterEach(()=>{ for(const root of roots.splice(0)) {
    if(path.dirname(path.resolve(root))!==path.resolve(os.tmpdir()) || !path.basename(root).startsWith('phase4-upgrade-')) throw new Error('unsafe-upgrade-test-cleanup');
    fs.rmSync(root,{ recursive:true,force:true });
} });
function fixture(version=20) {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'phase4-upgrade-')); roots.push(root);
    const file=path.join(root,'source.sqlite'),db=openLiveCampaignDb({ file,mode:'create-candidate' }),repo=new CampaignRepository(db);
    const campaign=repo.initialize({ adoptionDigest:'digest',incarnation:'incarnation',generation:'generation',nonce:'nonce' }),authority=new AuthorityRepository(db,campaign);
    liveTransaction(db,()=>{
        authority.transition('verify',{ sourceDigest:'source',proofDigest:'verification' }); authority.transition('prepare-cutover',{ sourceDigest:'source' });
        authority.transition('commit-cutover',{ sourceDigest:'source',nextEpoch:2 }); authority.openReadiness({ status:'verified',artifactDigest:'artifact',controlGeneration:3,head:null });
    });
    const binding=Object.fromEntries(['campaignId','adoptionDigest','incarnation','generation','nonce'].map(key=>[key,repo.binding()[key]]));
    const command=seedAcceptedCandidate(db,campaign,binding),accepted=createMutationService({ db,authorize:()=>true }).apply(command,binding);
    const npc={ campaignId:campaign,commandId:createStableId({ kind:'command',campaign,namespace:'upgrade.test',key:'npc' }),domainId:'identity-control',kind:'entity.create',provenance:{ origin:'current-user-action',writerId:'host.manual' },expectedOwner:'sqlite.identity',expectedFormatEpoch:2,expectedVersion:{ mode:'create-if-absent' },idempotency:{ mode:'caller-key',key:'npc' },payload:{ kind:'entity.create',entityKind:'npc',name:'Preserved NPC',controller:'engine',primaryPc:false } };
    createMutationService({ db,authorize:()=>true }).apply(npc,binding); db.close();
    // An exact historical schema fixture: remove only the later, empty additions.
    // All approved versions 1..version retain their original SQL/checksums.
    const historical=new Database(file);
    historical.exec('DROP INDEX narrator_activation; DROP TRIGGER IF EXISTS narrator_activation_retained_update; DROP TRIGGER IF EXISTS narrator_activation_retained_delete; DROP TABLE narrator_turn_bindings; DROP TABLE narrator_directions; DROP TABLE narrator_profiles; DROP TABLE narrator_scope_state; DROP TABLE narrator_authority; ');
    historical.prepare('DELETE FROM provenance WHERE writer IN (?,?)').run('host.narrator-activation','host.narrator-binding');
    if(version<22) historical.exec('DROP INDEX legacy_outcome_candidate; DROP TABLE legacy_replay_envelopes;');
    if(version===20) historical.exec('DROP TABLE legacy_owner_anchors;');
    historical.prepare('DELETE FROM live_schema_migrations WHERE version>?').run(version); historical.pragma(`user_version = ${version}`); historical.close();
    return { root,file,binding,command,accepted,recoveryFile:path.join(root,'recovery.sqlite'),destination:path.join(root,'upgraded.sqlite') };
}
for(const version of [20,21,22]) it(`upgrades schema ${version} on a native copy with exact Story, IDs, outcomes and all-core latch retained`,async()=>{
    const f=fixture(version),bytes=fs.readFileSync(f.file),before=inspectSchemaUpgradeSource({ file:f.file,binding:f.binding });
    expect(()=>openLiveCampaignDb({ file:f.file,mode:'open-live',binding:f.binding })).toThrow('live-schema-history-mismatch');
    expect(()=>openLiveCampaignDb({ file:f.file,mode:'upgrade-copy',binding:f.binding })).toThrow('native-upgrade-copy-required');
    const result=await createSchemaUpgradeCopy({ sourceFile:f.file,...f,assertFrozen:()=>{} });
    expect(result.source).toEqual(before); expect(result.upgraded.version).toBe(23);
    expect(inspectSchemaUpgradeSource({ file:f.recoveryFile,binding:f.binding })).toEqual(before);
    expect(fs.readFileSync(f.file)).toEqual(bytes);
    const reopened=openLiveCampaignDb({ file:f.destination,binding:f.binding,mode:'open-live' });
    try {
        expect(reopened.prepare('SELECT text FROM turn_revisions').get().text).toBe('  Exact 雪 prose.\n');
        expect(reopened.prepare('SELECT name FROM entities').get().name).toBe('Preserved NPC');
        expect(reopened.prepare('SELECT sum(first_write) n FROM domain_authority').get().n).toBe(6);
        expect(createMutationService({ db:reopened,authorize:()=>true }).apply(f.command,{ nonce:'stale-source' })).toMatchObject({ status:'duplicate',value:f.accepted.value });
        expect(reopened.prepare('SELECT count(*) n FROM legacy_replay_envelopes').get().n).toBe(0);
    } finally { reopened.close(); }
});
for(const point of ['schema-upgrade-recovery-snapshot','schema-upgrade-copy-created','schema-upgrade-migration-21','schema-upgrade-migration-22','schema-upgrade-migration-23','schema-upgrade-before-commit','schema-upgrade-committed']) it(`preserves authoritative bytes and recovery snapshot after interruption at ${point}`,async()=>{
    const f=fixture(),sourceHash=hash(fs.readFileSync(f.file)),before=inspectSchemaUpgradeSource({ file:f.file,binding:f.binding });
    await expect(createSchemaUpgradeCopy({ sourceFile:f.file,...f,assertFrozen:()=>{},boundary:stage=>{ if(stage===point) throw new Error('upgrade-interrupted'); } })).rejects.toThrow('upgrade-interrupted');
    expect(hash(fs.readFileSync(f.file))).toBe(sourceHash); expect(inspectSchemaUpgradeSource({ file:f.file,binding:f.binding })).toEqual(before);
    expect(inspectSchemaUpgradeSource({ file:f.recoveryFile,binding:f.binding })).toEqual(before);
    if(fs.existsSync(f.destination)) {
        const copy=inspectSchemaUpgradeSource({ file:f.destination,binding:f.binding });
        expect(copy.version).toBe(point==='schema-upgrade-committed'?23:20);
        expect(copy.control).toEqual(before.control);
    }
});
it('rejects stale freeze after native backup and refuses existing output or changed schema history',async()=>{
    const f=fixture(); let checks=0;
    await expect(createSchemaUpgradeCopy({ sourceFile:f.file,...f,assertFrozen:()=>{ if(++checks===2) throw new Error('stale-upgrade-fence'); } })).rejects.toThrow('stale-upgrade-fence');
    expect(inspectSchemaUpgradeSource({ file:f.recoveryFile,binding:f.binding }).version).toBe(20);
    await expect(createSchemaUpgradeCopy({ sourceFile:f.file,...f,assertFrozen:()=>{} })).rejects.toThrow('schema-upgrade-requires-new-copy');
    const db=new Database(f.file); db.prepare('UPDATE live_schema_migrations SET checksum=? WHERE version=1').run('0'.repeat(64)); db.close();
    expect(()=>inspectSchemaUpgradeSource({ file:f.file,binding:f.binding })).toThrow('live-schema-history-mismatch');
});
