import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { acquireLease } from '../../lib/dataDirectoryLease.js';
import { createCampaignFreeze } from '../../services/canonicalAuthority/campaignFreeze.js';
import { createAuthorityRouter } from '../../services/canonicalAuthority/router.js';
import { createShadowLifecycle } from '../../services/canonicalAuthority/shadowLifecycle.js';
import { createGenerationRestore } from '../../services/canonicalAuthority/generationRestore.js';
import { createGenerationRollback } from '../../services/canonicalAuthority/generationRollback.js';
import { createEmptyCampaignLifecycle } from '../../services/canonicalAuthority/emptyCampaign.js';
import { createGenerationDelete } from '../../services/canonicalAuthority/generationDelete.js';
import { createStorageCatalog } from '../../services/canonicalAdoption/storageCatalog.js';
import { createSchemaUpgradeLifecycle } from '../../services/canonicalAuthority/schemaUpgrade.js';

const input=JSON.parse(fs.readFileSync(process.argv[2],'utf8')),root=path.resolve(input.root);
if(!root.startsWith(path.resolve(input.allowedRoot)+path.sep)) throw new Error('disposable-host-root-required');
const lifetimeLease=acquireLease(root,'application-server'),freeze=createCampaignFreeze({ dataRoot:root });
const authority=createAuthorityRouter({ dataRoot:root,guardWrite:id=>freeze.assertWrite(id),admissionFence:id=>freeze.openFence(id),recoveryFence:(id,token)=>freeze.assertFrozen(id,token) });
const boundary=point=>{ if(point===input.killAt) process.exit(71); };
const conversion=createShadowLifecycle({ dataRoot:root,lifetimeLease,authority,freeze,cutoverEnabled:true,boundary });
const restoration=createGenerationRestore({ dataRoot:root,lifetimeLease,authority,freeze,boundary });
const rollback=createGenerationRollback({ dataRoot:root,lifetimeLease,authority,freeze,boundary });
const empty=createEmptyCampaignLifecycle({ dataRoot:root,lifetimeLease,authority,freeze,enabled:true,boundary });
const deletion=createGenerationDelete({ dataRoot:root,lifetimeLease,authority,freeze,enabled:true,boundary });
const upgrade=createSchemaUpgradeLifecycle({ dataRoot:root,lifetimeLease,authority,freeze,enabled:true,boundary });
const id=input.action.includes('empty')?'new':'source',sessions=['first','second'];
function acknowledge(token) { for(const session of sessions) { freeze.register(id,session); freeze.acknowledge(id,{ session,token,drained:true }); } }
function resumeFreeze(oldToken) {
    const previous=freeze.inspect(id);
    if(previous.phase==='open') return oldToken;
    for(const session of sessions) freeze.register(id,session);
    const resumed=freeze.resume(id,{ token:previous.token,expectedEpoch:previous.epoch }); acknowledge(resumed.token); return resumed.token;
}
try {
    let result;
    if(input.action==='empty') {
        result=await empty.initialize(id,{ requestId:input.requestId,name:'Direct process genesis' });
    } else if(input.action==='resume-empty') {
        const operation=JSON.parse(fs.readFileSync(path.join(root,'authority/empty-campaign-operations/new',input.requestId,'operation.json'),'utf8'));
        result=await empty.resume(id,{ requestId:input.requestId,freezeToken:resumeFreeze(operation.freezeToken) });
    } else if(input.action==='convert') {
        const preview=await conversion.preview(id,{ requestId:input.requestId }); await conversion.publish(id,{ requestId:input.requestId,previewDigest:preview.report.digest });
        for(const session of sessions) freeze.register(id,session);
        const prepared=freeze.prepare(id); acknowledge(prepared.token);
        await conversion.prepare(id,{ requestId:input.requestId,freezeToken:prepared.token });
        result=await conversion.convert(id,{ requestId:input.requestId,freezeToken:prepared.token });
    } else if(input.action==='resume-convert') {
        const operation=JSON.parse(fs.readFileSync(path.join(root,'authority/campaign-operations/source',input.requestId,'operation.json'),'utf8'));
        result=await conversion.resume(id,{ requestId:input.requestId,freezeToken:resumeFreeze(operation.final.freezeToken) });
    } else if(input.action==='reshadow') {
        for(const session of sessions) freeze.register(id,session);
        const prepared=freeze.prepare(id); acknowledge(prepared.token);
        result=await conversion.reshadow(id,{ requestId:input.requestId,freezeToken:prepared.token });
    } else if(input.action==='resume-reshadow') {
        const operation=JSON.parse(fs.readFileSync(path.join(root,'authority/campaign-operations/source',input.requestId,'operation.json'),'utf8'));
        result=await conversion.resume(id,{ requestId:input.requestId,freezeToken:resumeFreeze(operation.reshadow.pendingResume?.freezeToken ?? operation.reshadow.freezeToken) });
    } else if(input.action==='delete') {
        const storage=authority.resolve(id).storage;
        for(const session of sessions) freeze.register(id,session);
        const prepared=freeze.prepare(id); acknowledge(prepared.token);
        result=await deletion.remove(id,{ requestId:input.requestId,freezeToken:prepared.token,storage });
    } else if(input.action==='resume-delete') {
        const operation=JSON.parse(fs.readFileSync(path.join(root,'authority/delete-operations/source',input.requestId,'operation.json'),'utf8'));
        result=await deletion.resume(id,{ requestId:input.requestId,freezeToken:resumeFreeze(operation.pendingResume?.token ?? operation.freezeToken),storage:operation.binding });
    } else if(input.action==='recreate') {
        const entry=createStorageCatalog(root).inspect(id).binding;
        result=await empty.recreate(id,{ requestId:input.requestId,name:'Recreated process fixture',deletedIncarnation:entry.incarnation,assetDisposition:'preserve-shared' });
    } else if(input.action==='resume-recreate') {
        const operation=JSON.parse(fs.readFileSync(path.join(root,'authority/empty-campaign-operations/source',input.requestId,'operation.json'),'utf8'));
        result=await empty.resume(id,{ requestId:input.requestId,freezeToken:resumeFreeze(operation.freezeToken) });
    } else if(input.action==='upgrade') {
        const storage=authority.resolve(id).storage,file=createStorageCatalog(root).inspect(id).dbFile;
        authority.close();
        const db=new Database(file);
        db.exec('DROP INDEX narrator_activation; DROP TRIGGER IF EXISTS narrator_activation_retained_update; DROP TRIGGER IF EXISTS narrator_activation_retained_delete; DROP TABLE narrator_turn_bindings; DROP TABLE narrator_directions; DROP TABLE narrator_profiles; DROP TABLE narrator_scope_state; DROP TABLE narrator_authority; DROP INDEX legacy_outcome_candidate; DROP TABLE legacy_replay_envelopes; DROP TABLE legacy_owner_anchors;');
    db.prepare('DELETE FROM provenance WHERE writer IN (?,?)').run('host.narrator-activation','host.narrator-binding');
        db.prepare('DELETE FROM live_schema_migrations WHERE version>20').run(); db.pragma('user_version = 20'); db.close();
        for(const session of sessions) freeze.register(id,session);
        const prepared=upgrade.prepare(id,{ storage }); acknowledge(prepared.token);
        result=await upgrade.upgrade(id,{ requestId:input.requestId,storage,freezeToken:prepared.token });
    } else if(input.action==='resume-upgrade') {
        const operation=JSON.parse(fs.readFileSync(path.join(root,'authority/schema-upgrade-operations/source',input.requestId,'operation.json'),'utf8'));
        result=await upgrade.upgrade(id,{ requestId:input.requestId,storage:operation.binding,freezeToken:resumeFreeze(operation.resumePending?.token ?? operation.freezeToken) });
    } else if(input.action==='rename') {
        const storage=authority.resolve(id).storage;
        for(const session of sessions) freeze.register(id,session);
        const prepared=freeze.prepare(id); acknowledge(prepared.token);
        result=await restoration.rename(id,{ requestId:input.requestId,storage,freezeToken:prepared.token,newStorageKey:'renamed' });
    } else if(input.action==='resume-rename') {
        const operation=JSON.parse(fs.readFileSync(path.join(root,'authority/restore-operations/source',input.requestId,'operation.json'),'utf8'));
        result=await restoration.rename(id,{ requestId:input.requestId,storage:operation.oldBinding,freezeToken:resumeFreeze(operation.freezeToken),newStorageKey:operation.newStorageKey });
    } else if(input.action==='restore' || input.action==='restore-legacy') {
        for(const session of sessions) freeze.register(id,session);
        const backup=await freeze.withRequest({ campaign:id,session:'first',epoch:freeze.read(id).epoch,category:'backup' },()=>authority.backupCurrent(id,{ label:'Process restore' }));
        const prepared=freeze.prepare(id); acknowledge(prepared.token);
        await freeze.seal(id,{ token:prepared.token,verifyResolved:()=>authority.assertQuiescent(id) });
        result=await restoration.restore(id,{ requestId:input.requestId,timestamp:backup.timestamp,freezeToken:prepared.token });
    } else if(input.action==='resume-restore' || input.action==='resume-restore-legacy') {
        const operation=JSON.parse(fs.readFileSync(path.join(root,'authority/restore-operations/source',input.requestId,'operation.json'),'utf8'));
        result=await restoration.restore(id,{ requestId:input.requestId,timestamp:operation.timestamp,freezeToken:resumeFreeze(operation.freezeToken) });
    } else if(input.action==='rollback') {
        for(const session of sessions) freeze.register(id,session);
        const prepared=freeze.prepare(id); acknowledge(prepared.token);
        await freeze.seal(id,{ token:prepared.token,verifyResolved:()=>authority.assertQuiescent(id) });
        result=await rollback.rollback(id,{ requestId:input.requestId,freezeToken:prepared.token });
    } else if(input.action==='resume-rollback') {
        const operation=JSON.parse(fs.readFileSync(path.join(root,'authority/rollback-operations/source',input.requestId,'operation.json'),'utf8'));
        result=await rollback.rollback(id,{ requestId:input.requestId,freezeToken:resumeFreeze(operation.freezeToken) });
    } else throw new Error('unknown-disposable-action');
    const selected=result.stage==='deleted'?{ selection:'closed',incarnation:createStorageCatalog(root).inspect(id).binding.incarnation }:authority.resolve(result.newStorageKey ?? id);
    process.stdout.write(JSON.stringify({ phase:result.phase ?? result.stage,authority:selected }));
} finally { authority.close(); lifetimeLease.release(); }
