import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import express from 'express';
import request from 'supertest';
import { acquireLease } from '../../server/lib/dataDirectoryLease.js';
import { createCampaignFreeze } from '../../server/services/canonicalAuthority/campaignFreeze.js';
import { createAuthorityRouter } from '../../server/services/canonicalAuthority/router.js';
import { createEmptyCampaignLifecycle } from '../../server/services/canonicalAuthority/emptyCampaign.js';
import { createSchemaUpgradeLifecycle } from '../../server/services/canonicalAuthority/schemaUpgrade.js';
import { createCanonicalSchemaUpgradeRoutes } from '../../server/routes/canonicalSchemaUpgrade.js';
import { createStorageCatalog } from '../../server/services/canonicalAdoption/storageCatalog.js';
import { canonical,hash } from '../../server/repositories/live/value.js';

export async function evaluateSchemaUpgrade(assert) {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'phase4-upgrade-eval-')),lease=acquireLease(root,'application-server'),freeze=createCampaignFreeze({ dataRoot:root });
    const authority=createAuthorityRouter({ dataRoot:root,guardWrite:id=>freeze.assertWrite(id),admissionFence:id=>freeze.openFence(id),recoveryFence:(id,token)=>freeze.assertFrozen(id,token) });
    try {
        await createEmptyCampaignLifecycle({ dataRoot:root,lifetimeLease:lease,authority,freeze,enabled:true }).initialize('new',{ requestId:randomUUID(),name:'Schema upgrade evaluation' });
        const storage=authority.resolve('new').storage,file=createStorageCatalog(root).inspect('new').dbFile;
        authority.close();
        const db=new Database(file);
        db.exec('DROP INDEX narrator_activation; DROP TRIGGER IF EXISTS narrator_activation_retained_update; DROP TRIGGER IF EXISTS narrator_activation_retained_delete; DROP TABLE narrator_turn_bindings; DROP TABLE narrator_directions; DROP TABLE narrator_profiles; DROP TABLE narrator_scope_state; DROP TABLE narrator_authority; DROP INDEX legacy_outcome_candidate; DROP TABLE legacy_replay_envelopes; DROP TABLE legacy_owner_anchors;');
    db.prepare('DELETE FROM provenance WHERE writer IN (?,?)').run('host.narrator-activation','host.narrator-binding');
        db.prepare('DELETE FROM live_schema_migrations WHERE version>20').run(); db.pragma('user_version = 20'); db.close();
        const before=hash(fs.readFileSync(file)),app=express(); app.use(express.json());
        app.use(createCanonicalSchemaUpgradeRoutes(createSchemaUpgradeLifecycle({ dataRoot:root,lifetimeLease:lease,authority,freeze,enabled:true })));
        const prepared=await request(app).post('/api/campaigns/new/authority/upgrade/prepare').send({ storage });
        assert(prepared.status===200,'upgrade-eval-prepare-failed');
        const body={ requestId:randomUUID(),storage,freezeToken:prepared.body.token },result=await request(app).post('/api/campaigns/new/authority/upgrade').send(body);
        assert(result.status===200 && result.body.stage==='ready','upgrade-eval-publication-failed');
        assert(hash(fs.readFileSync(file))===before,'upgrade-eval-source-mutated');
        const current=authority.resolve('new');
        assert(current.storage.campaignId===storage.campaignId && current.storage.generation!==storage.generation && current.storage.nonce!==storage.nonce,'upgrade-eval-currentness-conflict');
        assert(authority.hydrate('new').state.messages.length===0 && !current.firstWrite,'upgrade-eval-fiction-or-latch-changed');
        const retry=await request(app).post('/api/campaigns/new/authority/upgrade/resume').send(body);
        assert(retry.status===200 && canonical(retry.body)===canonical(result.body),'upgrade-eval-retry-conflict');
        authority.close(); assert(authority.resolve('new').storage.generation===current.storage.generation,'upgrade-eval-reopen-conflict');
        return { fixture:'mounted-schema-upgrade-publication',fromVersion:20,toVersion:23,sourceBytes:'unchanged',identity:'preserved',currentness:'rotated',recovery:'two-native-isolated-proofs',publication:'ready-after-proof',retry:'original-result',reopen:'same-generation',firstWriteLatch:false,modelCalls:0,vectorCalls:0 };
    } finally {
        authority.close(); lease.release();
        for(const [family,fields] of [['empty-campaign-operations',['proofWorkspace']],['schema-upgrade-operations',['preWorkspace','upgradeWorkspace']]]) {
            const directory=path.join(root,'authority',family,'new');
            if(fs.existsSync(directory)) for(const name of fs.readdirSync(directory)) {
                const record=JSON.parse(fs.readFileSync(path.join(directory,name,'operation.json'),'utf8'));
                for(const workspace of [...fields.map(field=>record[field]),...(record.recoveryWorkspaces ?? [])].filter(Boolean)) {
                    if(path.dirname(path.resolve(workspace))!==path.resolve(os.tmpdir()) || !path.basename(workspace).startsWith('phase4-isolated-proof-')) throw new Error('unsafe-upgrade-proof-cleanup');
                    fs.rmSync(workspace,{ recursive:true,force:true });
                }
            }
        }
        if(path.dirname(root)!==path.resolve(os.tmpdir()) || !path.basename(root).startsWith('phase4-upgrade-eval-')) throw new Error('unsafe-upgrade-eval-cleanup');
        fs.rmSync(root,{ recursive:true,force:true });
    }
}
