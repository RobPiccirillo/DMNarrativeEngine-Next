import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { createStableId, parseStableId, getStableIdCampaign, ROOT_CAMPAIGN_SCOPE } from '@narrative/engine/contracts/identity';
import { migration } from './live-migrations/001-core.js';
import { migration as adoptionCoverageMigration } from './live-migrations/002-adoption-coverage.js';
import { migration as runtimeLifecycleMigration } from './live-migrations/003-runtime-lifecycle.js';
import { migration as hostAliasesMigration } from './live-migrations/004-host-aliases.js';
import { migration as shadowObservationsMigration } from './live-migrations/005-shadow-observations.js';
import { migration as stageMembershipMigration } from './live-migrations/006-stage-membership.js';
import { migration as adoptedLegacyJournalMigration } from './live-migrations/007-adopted-legacy-journal.js';
import { migration as shadowOperationsMigration } from './live-migrations/008-shadow-operations.js';
import { migration as stageMembershipFenceMigration } from './live-migrations/009-stage-membership-fence.js';
import { migration as shadowLifecycleWitnessMigration } from './live-migrations/010-shadow-lifecycle-witness.js';
import { migration as shadowRemainderProofMigration } from './live-migrations/011-shadow-remainder-proof.js';
import { migration as shadowCollectionHolderMigration } from './live-migrations/012-shadow-collection-holder.js';
import { migration as shadowRefreshMigration } from './live-migrations/013-shadow-refresh.js';
import { migration as shadowSourceSealMigration } from './live-migrations/014-shadow-source-seal.js';
import { migration as candidateInitialPayloadMigration } from './live-migrations/015-candidate-initial-payload.js';
import { migration as generationReadinessMigration } from './live-migrations/016-generation-readiness.js';
import { migration as restoredReadinessMigration } from './live-migrations/017-restored-readiness.js';
import { migration as rollbackReadinessMigration } from './live-migrations/018-rollback-readiness.js';
import { migration as displacedAcceptanceMigration } from './live-migrations/019-displaced-acceptance.js';
import { migration as emptyGenesisMigration } from './live-migrations/020-empty-genesis.js';
import { migration as legacyOwnerAnchorsMigration } from './live-migrations/021-legacy-owner-anchors.js';
import { migration as legacyReplayEnvelopesMigration } from './live-migrations/022-legacy-replay-envelopes.js';
import { migration as narratorDirectionMigration } from './live-migrations/023-narrator-direction.js';
import { canonical, digest, fail, storyHash } from '../repositories/live/value.js';
import { isNarratorRestoreCommand } from '../repositories/live/NarratorRecoveryRepository.js';

export const LIVE_APPLICATION_ID = 0x444d4e34;
export const LIVE_MIGRATIONS = Object.freeze([migration,adoptionCoverageMigration,runtimeLifecycleMigration,hostAliasesMigration,shadowObservationsMigration,stageMembershipMigration,adoptedLegacyJournalMigration,shadowOperationsMigration,stageMembershipFenceMigration,shadowLifecycleWitnessMigration,shadowRemainderProofMigration,shadowCollectionHolderMigration,shadowRefreshMigration,shadowSourceSealMigration,candidateInitialPayloadMigration,generationReadinessMigration,restoredReadinessMigration,rollbackReadinessMigration,displacedAcceptanceMigration,emptyGenesisMigration,legacyOwnerAnchorsMigration,legacyReplayEnvelopesMigration,narratorDirectionMigration]);
const commandContexts=new WeakMap();
const transactionFrames=new WeakMap();
// Only the native-copy routine below can request writable migration access.
// A caller-supplied mode must never upgrade the sole authoritative database.
const upgradeCopies=new WeakSet();
function initializeCommandContext(db,context) {
    if(!context || context.initialized) return;
    if(!db.inTransaction) fail('core-command-transaction-required');
    const command=context.command;
    context.consumed=Boolean(db.prepare('SELECT 1 FROM command_outcomes WHERE campaign=? AND domain=? AND mode=? AND logical_key=?').get(command.campaignId,command.domainId,command.idempotency.mode,command.idempotency.mode==='caller-key'?command.idempotency.key:command.commandId));
    context.initialized=true;
}
function assertCommandDecision(db,context) {
    if(context?.narratorWrites) {
        const command=context.command;
        const owner=db.prepare('SELECT first_write,first_command,stage FROM narrator_authority WHERE campaign=?').get(command.campaignId);
        const outcome=db.prepare('SELECT 1 FROM command_outcomes WHERE campaign=? AND domain=? AND mode=? AND logical_key=?').get(command.campaignId,command.domainId,command.idempotency.mode,command.idempotency.mode==='caller-key'?command.idempotency.key:command.commandId);
        if(!owner?.first_write || owner.stage!=='retired' || !outcome || !context.narratorLatchWrites) fail('atomic-narrator-decision-required');
        if(!db.prepare('SELECT 1 FROM command_outcomes WHERE campaign=? AND command_id=?').get(command.campaignId,owner.first_command)) fail('narrator-first-write-outcome-required');
    }
    if(!context?.writes) return;
    const command=context.command,rows=db.prepare('SELECT first_write FROM domain_authority WHERE campaign=?').all(command.campaignId);
    const outcome=db.prepare('SELECT 1 FROM command_outcomes WHERE campaign=? AND domain=? AND mode=? AND logical_key=?').get(command.campaignId,command.domainId,command.idempotency.mode,command.idempotency.mode==='caller-key'?command.idempotency.key:command.commandId);
    if(rows.length!==6 || rows.some(row=>row.first_write!==1) || !outcome) fail('atomic-core-decision-required');
}
export function runLiveCommand(db,command,action) {
    if (commandContexts.has(db)) fail('nested-core-command');
    if(db.inTransaction && !transactionFrames.get(db)?.length) fail('core-command-transaction-required');
    const context={ command,writes:0,narratorWrites:0,narratorLatchWrites:0,initialized:false,consumed:false }; commandContexts.set(db,context);
    for(const frame of transactionFrames.get(db) ?? []) frame.contexts.add(context);
    try {
        if(db.inTransaction) initializeCommandContext(db,context);
        const result=action();
        if(context.failure) throw context.failure;
        if((context.writes || context.narratorWrites) && db.inTransaction) { assertCoreCoherence(db); assertCommandDecision(db,context); }
        return result;
    } catch(error) {
        if(context.writes || context.narratorWrites) context.failure ??= error;
        throw error;
    } finally { commandContexts.delete(db); }
}
export function liveTransaction(db, callback) {
    if (callback.constructor.name === 'AsyncFunction') fail('async-transaction-refused');
    return db.transaction(() => {
        const frames=transactionFrames.get(db) ?? [],frame={ contexts:new Set() },context=commandContexts.get(db);
        frames.push(frame); transactionFrames.set(db,frames);
        if(context) frame.contexts.add(context);
        try {
            initializeCommandContext(db,context);
            const result = callback();
            if (result && typeof result.then === 'function') fail('async-transaction-refused');
            assertCoreCoherence(db);
            for(const decision of frame.contexts) {
                if(decision.failure) throw decision.failure;
                assertCommandDecision(db,decision);
            }
            return result;
        } catch(error) {
            if(context?.writes || context?.narratorWrites) context.failure ??= error;
            throw error;
        } finally { frames.pop(); if(!frames.length) transactionFrames.delete(db); }
    }).immediate();
}
export function assertCoreCoherence(db) {
    const rows = db.prepare('SELECT * FROM domain_authority ORDER BY domain').all();
    if (!rows.length) return;
    if (rows.length !== 6 || new Set(rows.map(row => canonical([row.campaign,row.stage,row.epoch,row.control_generation,row.first_write,row.first_command,row.first_commit]))).size !== 1) fail('incoherent-core-control');
    if(rows.some(row=>['legacy','shadow'].includes(row.stage) && row.first_write || row.stage==='retired' && !row.first_write)) fail('incoherent-core-stage-latch');
    for (const row of rows) if (row.owner !== (['legacy','shadow'].includes(row.stage) ? 'legacy-runtime' : ({ 'narrative-evidence':'sqlite.canonical', 'draft-messages':'sqlite.lifecycle', 'identity-control':'sqlite.identity', 'presence-location':'sqlite.presence', 'health-conditions':'sqlite.health', inventory:'sqlite.inventory' })[row.domain])) fail('incoherent-core-owner');
}
export function liveIntegrity(db, full = true) {
    if (db.pragma(full ? 'integrity_check' : 'quick_check', { simple: true }) !== 'ok' || db.pragma('foreign_key_check').length) fail('live-integrity-failed');
    assertCoreCoherence(db);
    if(db.pragma('user_version',{ simple:true })>=23) {
        const control=db.prepare('SELECT * FROM narrator_authority').get();
        const activation=db.prepare("SELECT id FROM provenance WHERE writer='host.narrator-activation' LIMIT 1").get();
        const scope=db.prepare('SELECT * FROM narrator_scope_state').get();
        if(Boolean(control)!==Boolean(activation) || Boolean(scope)!==Boolean(control) || control && (control.first_write!==1 || control.stage!=='retired' || !db.prepare('SELECT 1 FROM provenance WHERE campaign=? AND id=?').get(control.campaign,control.verification))) fail('narrator-control-recovery-required');
    }
}
function verifyHistory(db, allowUpgradeSource=false) {
    if (db.pragma('application_id', { simple: true }) !== LIVE_APPLICATION_ID || db.prepare('SELECT role FROM live_role WHERE singleton=1').get()?.role !== 'live-campaign-v1') fail('wrong-live-role');
    const history = db.prepare('SELECT * FROM live_schema_migrations ORDER BY version').all();
    if ((!allowUpgradeSource && history.length !== LIVE_MIGRATIONS.length) || history.length<20 || history.length>LIVE_MIGRATIONS.length || history.some((row,i) => row.version !== i+1 || row.name !== LIVE_MIGRATIONS[i].name || row.checksum !== digest(LIVE_MIGRATIONS[i])) || db.pragma('user_version', { simple: true }) !== history.length) fail('live-schema-history-mismatch');
    return history;
}
export function openLiveCampaignDb(options) {
    const { file,mode,binding }=options;
    if (!path.isAbsolute(file) || !['create-candidate','open-live','inspect-readonly','inspect-upgrade-source','upgrade-copy'].includes(mode)) fail('invalid-live-db-options');
    if(mode==='upgrade-copy' && !upgradeCopies.has(options)) fail('native-upgrade-copy-required');
    if (['open-live','upgrade-copy','inspect-upgrade-source'].includes(mode) && (!binding || ['campaignId','adoptionDigest','incarnation','generation','nonce'].some(key=>typeof binding[key]!=='string' || !binding[key]))) fail('live-binding-required');
    const create = mode === 'create-candidate', readonly = ['inspect-readonly','inspect-upgrade-source'].includes(mode);
    if (create && fs.existsSync(file)) fail('live-destination-exists');
    if (!create && !fs.existsSync(file)) fail('adopted-db-missing');
    if (create) fs.mkdirSync(path.dirname(file), { recursive: true });
    const db = new Database(process.platform==='win32'?path.toNamespacedPath(file):file, { readonly, fileMustExist: !create, timeout: 5000 });
    db.function('live_id_valid', { deterministic: true }, (id,kind,campaign) => Number(!!parseStableId(id,kind) && (kind === 'campaign' ? id === campaign : getStableIdCampaign(id) === campaign)));
    db.function('live_new_id', (kind,campaign,random) => createStableId({ kind, campaign: kind === 'campaign' ? ROOT_CAMPAIGN_SCOPE : campaign, namespace: 'canonical.live.v1', key: random }));
    db.function('live_story_hash', { deterministic: true }, storyHash);
    db.function('live_core_write', campaign=>{
        const context=commandContexts.get(db);
        if (!db.inTransaction || !context?.initialized || context.command.campaignId!==campaign) fail('core-command-transaction-required');
        if(context.consumed) fail('consumed-command-write-rejected');
        context.writes++; return 1;
    });
    db.function('live_narrator_write', (campaign,table)=>{
        const context=commandContexts.get(db);
        if(!db.inTransaction || !context?.initialized || context.command.campaignId!==campaign) fail('narrator-command-transaction-required');
        if(context.consumed) fail('consumed-command-write-rejected');
        if(context.command.domainId!=='narrator-direction' && context.command.kind!=='draft.begin') fail('narrator-command-not-authorized');
        context.narratorWrites++;
        if(table==='narrator_authority') context.narratorLatchWrites++;
        return 1;
    });
    db.function('live_narrator_restore',campaign=>Number(commandContexts.get(db)?.command.campaignId===campaign && isNarratorRestoreCommand(commandContexts.get(db).command)));
    try {
        if (!create) verifyHistory(db,mode==='inspect-upgrade-source' || mode==='upgrade-copy');
        db.pragma('foreign_keys = ON');
        if (db.pragma('foreign_keys', { simple: true }) !== 1) fail('live-foreign-keys-unavailable');
        if (!readonly) {
            if (db.pragma('journal_mode = WAL', { simple: true }) !== 'wal') fail('live-wal-unavailable');
            db.pragma('synchronous = FULL');
            if (db.pragma('synchronous', { simple: true }) !== 2) fail('live-full-sync-unavailable');
        }
        if (create) {
            db.transaction(() => {
                db.pragma(`application_id = ${LIVE_APPLICATION_ID}`);
                db.exec('CREATE TABLE live_schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL) STRICT');
                for (const item of LIVE_MIGRATIONS) { db.exec(item.sql); db.prepare('INSERT INTO live_schema_migrations VALUES (?,?,?)').run(item.version,item.name,digest(item)); db.pragma(`user_version = ${item.version}`); }
            }).immediate();
        }
        if (create) verifyHistory(db);
        if (binding) {
            const actual = db.prepare('SELECT c.id AS campaignId,c.adoption_digest AS adoptionDigest,s.incarnation,s.generation,s.nonce FROM campaigns c JOIN campaign_storage s ON c.id=s.campaign').get();
            if (!actual || ['campaignId','adoptionDigest','incarnation','generation','nonce'].some(key => binding[key]!==undefined && actual[key]!==binding[key])) fail('live-binding-mismatch');
        }
        liveIntegrity(db,false);
        return db;
    } catch (error) { db.close(); if (error.code?.startsWith('SQLITE')) fail('live-database-recovery-required'); throw error; }
}

function upgradeInventory(db) {
    const history=verifyHistory(db,true);
    const names=db.prepare("SELECT name,sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
    const tables=names.filter(row=>row.name!=='live_schema_migrations').map(({ name,sql })=>{
        const rows=db.prepare('SELECT * FROM "'+name.replaceAll('"','""')+'"').all().map(row=>canonical(Object.fromEntries(Object.entries(row).map(([key,value])=>[key,Buffer.isBuffer(value)?{ blob:value.toString('hex') }:value])))).sort();
        return { name,sql,rows:rows.length,digest:digest(rows) };
    });
    const binding=db.prepare('SELECT c.id AS campaignId,c.adoption_digest AS adoptionDigest,s.incarnation,s.generation,s.nonce FROM campaigns c JOIN campaign_storage s ON c.id=s.campaign').get();
    if(!binding) fail('missing-canonical-campaign');
    const control=db.prepare('SELECT * FROM domain_authority ORDER BY domain').all();
    if(control.length!==6 || control.some(row=>!['sqlite','retired'].includes(row.stage))) fail('schema-upgrade-requires-sql-owner');
    liveIntegrity(db);
    const storage=db.prepare('SELECT * FROM campaign_storage').get(),head=db.prepare('SELECT * FROM canonical_head').get();
    const unresolved=[
        "SELECT count(*) n FROM legacy_effect_batches WHERE status<>'completed'",
        "SELECT count(*) n FROM acceptance_preparations WHERE disposition='current' AND status<>'acknowledged'",
        "SELECT count(*) n FROM adopted_legacy_commands WHERE status<>'completed' OR acknowledged=0",
        "SELECT count(*) n FROM adopted_legacy_file_intents WHERE status='pending'",
    ].map(sql=>db.prepare(sql).get().n);
    return { format:'live-schema-upgrade-inventory-v1',version:history.length,history,binding,control,storage,head,unresolved,tables,digest:digest({ history,binding,control,storage,head,unresolved,tables }) };
}

/** Explicit inspection of a known historical schema is read-only and cannot
 * select gameplay authority. Normal opens still require the current schema. */
export function inspectLiveUpgradeSource({ file,binding }) {
    const db=openLiveCampaignDb({ file,binding,mode:'inspect-upgrade-source' });
    try { return upgradeInventory(db); } finally { db.close(); }
}

export function verifyLiveUpgradeSourceEvidence({ file,binding,expectedInventory,upgradedFile }) {
    const source=inspectLiveUpgradeSource({ file,binding });
    if(canonical(source)!==canonical(expectedInventory)) fail('schema-upgrade-source-evidence-conflict');
    const upgraded=openLiveCampaignDb({ file:upgradedFile,mode:'inspect-readonly' });
    try {
        const current=upgradeInventory(upgraded);
        if(['campaignId','adoptionDigest','incarnation'].some(key=>current.binding[key]!==binding[key])) fail('schema-upgrade-evidence-scope-conflict');
        const sameGeneration=current.binding.generation===binding.generation;
        if(sameGeneration && (canonical(current.binding)!==canonical(binding) || canonical(current.control)!==canonical(source.control) || source.tables.some(table=>canonical(current.tables.find(row=>row.name===table.name))!==canonical(table)))) fail('schema-upgrade-data-changed');
        if(source.control.some(row=>row.first_write) && current.control.some(row=>!row.first_write)) fail('schema-upgrade-latch-lost');
        return { inventoryDigest:source.digest,version:source.version,generation:binding.generation,preservation:sameGeneration?'verified-existing-table-data':'retained-historical-source' };
    } finally { upgraded.close(); }
}

/** Native snapshot first, then migration on a second, freshly created copy.
 * Both copies are retained on failure. No caller-provided SQL is accepted. */
export async function upgradeLiveCampaignCopy({ sourceFile,binding,recoveryFile,destination,assertFrozen,boundary=()=>{} }) {
    if(typeof assertFrozen!=='function') fail('schema-upgrade-freeze-required');
    const targets=[recoveryFile,destination];
    if(targets.some(file=>typeof file!=='string' || !path.isAbsolute(file) || fs.existsSync(file))) fail('schema-upgrade-requires-new-copy');
    const resolved=targets.map(file=>path.join(fs.realpathSync(path.dirname(file)),path.basename(file)).toLowerCase());
    if(new Set([...resolved,fs.realpathSync(sourceFile).toLowerCase()]).size!==3) fail('schema-upgrade-path-conflict');
    for(const file of targets) for(const suffix of ['','-wal','-shm']) if(fs.existsSync(file+suffix)) fail('schema-upgrade-requires-new-copy');
    const fileIdentity=()=>{ const stat=fs.lstatSync(sourceFile); if(stat.isSymbolicLink() || !stat.isFile()) fail('schema-upgrade-source-moved'); return canonical([stat.dev,stat.ino,stat.birthtimeMs]); },identity=fileIdentity();
    const guard=()=>{ assertFrozen(); if(fileIdentity()!==identity) fail('schema-upgrade-source-moved'); };
    guard(); const source=openLiveCampaignDb({ file:sourceFile,binding,mode:'inspect-upgrade-source' });
    try {
        const before=upgradeInventory(source);
        // These approved migrations add tables/indexes only. A later migration
        // needs its own typed preservation policy before this path supports it.
        if(before.version>=LIVE_MIGRATIONS.length) fail('schema-upgrade-not-required');
        if(LIVE_MIGRATIONS.length!==23 || ![20,21,22].includes(before.version)) fail('unsupported-live-schema-upgrade');
        await source.backup(process.platform==='win32'?path.toNamespacedPath(recoveryFile):recoveryFile);
        guard(); if(canonical(upgradeInventory(source))!==canonical(before)) fail('schema-upgrade-source-moved');
        const recovery=openLiveCampaignDb({ file:recoveryFile,binding,mode:'inspect-upgrade-source' });
        try {
            if(canonical(upgradeInventory(recovery))!==canonical(before)) fail('schema-upgrade-backup-mismatch');
            boundary('schema-upgrade-recovery-snapshot'); guard();
            for(const suffix of ['','-wal','-shm']) if(fs.existsSync(destination+suffix)) fail('schema-upgrade-requires-new-copy');
            await recovery.backup(process.platform==='win32'?path.toNamespacedPath(destination):destination);
        } finally { recovery.close(); }
        guard(); boundary('schema-upgrade-copy-created');
        const options={ file:destination,binding,mode:'upgrade-copy' }; upgradeCopies.add(options);
        const copy=openLiveCampaignDb(options);
        try {
            const result=copy.transaction(()=>{
                guard();
                if(canonical(upgradeInventory(copy))!==canonical(before)) fail('schema-upgrade-copy-mismatch');
                for(const item of LIVE_MIGRATIONS.slice(before.version)) {
                    copy.exec(item.sql);
                    copy.prepare('INSERT INTO live_schema_migrations VALUES (?,?,?)').run(item.version,item.name,digest(item));
                    copy.pragma(`user_version = ${item.version}`);
                    boundary('schema-upgrade-migration-'+item.version); guard();
                }
                verifyHistory(copy); liveIntegrity(copy);
                const after=upgradeInventory(copy);
                if(canonical(after.binding)!==canonical(before.binding) || canonical(after.control)!==canonical(before.control) || before.tables.some(table=>canonical(after.tables.find(row=>row.name===table.name))!==canonical(table))) fail('schema-upgrade-data-changed');
                guard(); boundary('schema-upgrade-before-commit'); return after;
            }).immediate();
            boundary('schema-upgrade-committed'); guard();
            if(canonical(upgradeInventory(source))!==canonical(before)) fail('schema-upgrade-source-moved');
            return { source:before,upgraded:result,recoveryFile,destination };
        } finally { copy.close(); }
    } finally { source.close(); }
}
