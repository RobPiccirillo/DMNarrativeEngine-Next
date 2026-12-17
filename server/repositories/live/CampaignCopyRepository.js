import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { getStableIdCampaign,parseStableId } from '@narrative/engine/contracts/identity';
import { openLiveCampaignDb,liveTransaction,liveIntegrity } from '../../db/liveCampaignDb.js';
import { CampaignRepository } from './CampaignRepository.js';
import { BackupRepository,recoveryState } from './BackupRepository.js';
import { canonical,digest,hash,fail } from './value.js';
import { genesisBindingDigest } from './GenesisRepository.js';
import { AuthorityRepository } from './AuthorityRepository.js';

const prose=new Set(['text','user_text','source_action','content','displayContent','archivedUserText','visible_abort_text','name','label','display_name']);
export function rebindCopyReferences(value,idMap,key='') {
    if(prose.has(key)) return value;
    const map=new Map(idMap);
    if(typeof value==='string') return map.get(value) ?? value;
    if(Array.isArray(value)) return value.map(item=>rebindCopyReferences(item,idMap));
    if(value && typeof value==='object') return Object.fromEntries(Object.entries(value).map(([name,item])=>[map.get(name) ?? name,rebindCopyReferences(item,idMap,name)]));
    return value;
}
export function createCanonicalCampaignCopy({ sourceFile,destination,incarnation,generation,nonce,requestId,sourceArtifactDigest=null,assertCurrent }) {
    if(typeof assertCurrent!=='function' || fs.existsSync(destination)) fail('copy-requires-new-database');
    const source=openLiveCampaignDb({ file:sourceFile,mode:'inspect-readonly' }),target=openLiveCampaignDb({ file:destination,mode:'create-candidate' });
    try {
        const original=recoveryState(source); new BackupRepository(source).assertReconciled();
        if(original.storage.gate!=='ready' || original.control.some(row=>!['sqlite','retired'].includes(row.stage))) fail('copy-requires-ready-canonical-source');
        return liveTransaction(target,()=>{
            assertCurrent(); target.pragma('defer_foreign_keys = ON');
            const allocator=new CampaignRepository(target),campaign=allocator.allocate('campaign'),map=new Map([[original.campaign,campaign]]),keys=new Map();
            const tables=source.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'canonical_fts%' AND name NOT IN('live_role','live_schema_migrations','generation_readiness') ORDER BY name").all().map(row=>row.name);
            const records=new Map(tables.map(table=>[table,source.prepare(`SELECT * FROM ${table}`).all()]));
            function collect(value) {
                if(typeof value==='string') {
                    if(value.startsWith('sid:1:c:')) {
                        let decoded; try { decoded=JSON.parse(decodeURIComponent(value.slice(8))); } catch { return; }
                        if(Array.isArray(decoded) && parseStableId(value,decoded[0]) && getStableIdCampaign(value)===original.campaign && !map.has(value)) map.set(value,allocator.allocate(decoded[0],campaign));
                    } else if(/^[\[{]/.test(value)) { try { collect(JSON.parse(value)); } catch { /* Non-JSON text remains exact. */ } }
                } else if(Array.isArray(value)) value.forEach(collect);
                else if(value && typeof value==='object') for(const [key,item] of Object.entries(value)) if(!prose.has(key)) collect(item);
            }
            for(const rows of records.values()) for(const row of rows) collect(row);
            for(const [table,rows] of records) for(const row of rows) {
                for(const field of ['operation_key','logical_key']) if(typeof row[field]==='string' && !map.has(row[field])) keys.set(row[field],'copy:'+digest({ campaign,key:row[field] }));
                if(table==='draft_transitions' && typeof row.operation_key==='string') keys.set(row.operation_key,randomUUID());
            }
            function rewrite(value,key='') {
                if(prose.has(key)) return value;
                if(typeof value==='string') {
                    if(map.has(value)) return map.get(value);
                    if(keys.has(value)) return keys.get(value);
                    if(/^[\[{]/.test(value)) { try { return canonical(rewrite(JSON.parse(value))); } catch { return value; } }
                    let result=value;
                    for(const [before,after] of map) if(result.includes(before)) result=result.replaceAll(before,after);
                    return result;
                }
                if(Array.isArray(value)) return value.map(item=>rewrite(item));
                if(value && typeof value==='object') return Object.fromEntries(Object.entries(value).map(([name,item])=>[map.get(name) ?? keys.get(name) ?? name,rewrite(item,name)]));
                return value;
            }
            const triggers=target.prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger'").all();
            for(const trigger of triggers) target.exec(`DROP TRIGGER "${trigger.name}"`);
            let genesis=null;
            for(const [table,rows] of records) {
                for(const raw of rows) {
                    const row=Object.fromEntries(Object.entries(raw).map(([column,value])=>[column,rewrite(value,column)]));
                    if(table==='campaign_storage') Object.assign(row,{ incarnation,generation,nonce,gate:'recovery',lifecycle_version:row.lifecycle_version+1,state_version:row.state_version+1 });
                    if(table==='narrator_authority') { row.epoch++; row.control_revision++; }
                    if(table==='narrator_profiles') row.approved=0;
                    if(table==='narrator_directions' && ['active','pending'].includes(row.status)) Object.assign(row,{ status:row.kind==='guidance'?'expired':'removed',terminal_reason:'copy-boundary',version:row.version+1 });
                    if(table==='narrator_turn_bindings') row.snapshot_hash=hash(row.snapshot);
                    if(table==='domain_authority') { row.epoch++; row.control_generation++; }
                    if(table==='canonical_genesis') {
                        const parsed=JSON.parse(row.manifest),{ digest:_old,...body }=parsed;
                        Object.assign(body,{ incarnation,generation,nonce,requestId }); genesis={ ...body,digest:digest(body) };
                        row.manifest=canonical(genesis); row.manifest_digest=genesis.digest; row.operation_key=requestId;
                    }
                    if(table==='command_outcomes') {
                        row.disposition='historical'; row.semantic_digest=hash(row.semantic);
                        const result=JSON.parse(row.result);
                        if(result.narratorBinding) { result.narratorBinding.digest=digest(result.narratorBinding.snapshot); row.result=canonical(result); }
                    }
                    if(table==='adopted_legacy_file_intents') row.semantic_digest=hash(row.semantic);
                    if(table==='legacy_replay_envelopes') row.digest=digest(JSON.parse(row.envelope));
                    const columns=Object.keys(row);
                    target.prepare(`INSERT INTO ${table} (${columns.join(',')}) VALUES (${columns.map(()=>'?').join(',')})`).run(...columns.map(column=>row[column]));
                }
            }
            for(const row of target.prepare('SELECT draft,provenance,snapshot_hash FROM narrator_turn_bindings WHERE campaign=?').all(campaign)) {
                const evidence=target.prepare('SELECT semantic FROM provenance WHERE campaign=? AND id=?').get(campaign,row.provenance);
                const semantic={ ...JSON.parse(evidence.semantic),draft:row.draft,snapshotDigest:row.snapshot_hash };
                target.prepare('UPDATE provenance SET semantic=? WHERE campaign=? AND id=?').run(canonical(semantic),campaign,row.provenance);
            }
            target.prepare('INSERT INTO adoption_decisions VALUES (?,?,?) ON CONFLICT(campaign,id) DO UPDATE SET evidence=excluded.evidence').run(campaign,'canonical-copy',canonical({ sourceCampaign:original.campaign,sourceSemanticDigest:original.semanticDigest,requestId }));
            const mappings=target.prepare('SELECT * FROM identity_adoptions WHERE campaign=? ORDER BY source,locator,kind').all(campaign),decisions=target.prepare('SELECT * FROM adoption_decisions WHERE campaign=? ORDER BY id').all(campaign);
            const anchor=decisions.find(row=>row.id==='legacy-head-binding');
            const adoptionDigest=genesis?genesisBindingDigest(genesis):digest({ format:'canonical-adoption-ledger-v1',campaign,manifest:JSON.parse(anchor?.evidence ?? 'null')?.sourceManifest,incarnation,mappings,decisions });
            target.prepare('UPDATE campaigns SET adoption_digest=? WHERE id=?').run(adoptionDigest,campaign);
            const evidenceId=allocator.allocate('evidence',campaign),control=target.prepare('SELECT epoch,control_generation FROM domain_authority WHERE campaign=? LIMIT 1').get(campaign);
            const manifest={ format:'canonical-campaign-copy-v1',campaignId:campaign,sourceCampaign:original.campaign,sourceSemanticDigest:original.semanticDigest,sourceAdoptionDigest:original.adoptionDigest,sourceArtifactDigest,narratorPolicy:'profile-review-required-temporary-inactive',foreignNarratorBindings:(records.get('narrator_turn_bindings') ?? []).map(row=>({ draft:row.draft,digest:row.snapshot_hash })),incarnation,generation,nonce,requestId,idMap:[...map].sort(([a],[b])=>a.localeCompare(b)),commandKeys:[...keys].sort(([a],[b])=>a.localeCompare(b)) };
            const evidence={ ...manifest,digest:digest(manifest) };
            target.prepare('INSERT INTO provenance VALUES (?,?,?,?,?,?)').run(campaign,evidenceId,null,'import','host.campaign-copy',canonical(evidence));
            target.prepare('INSERT INTO core_transitions VALUES (?,?,?,?,?,?)').run(campaign,control.control_generation,'snapshot-restore',sourceArtifactDigest ?? evidence.digest,evidence.digest,evidenceId);
            for(const row of source.prepare('SELECT campaign,revision,text FROM canonical_fts').all()) target.prepare('INSERT INTO canonical_fts(campaign,revision,text) VALUES (?,?,?)').run(campaign,rewrite(row.revision),row.text);
            for(const trigger of triggers) target.exec(trigger.sql);
            liveIntegrity(target); assertCurrent();
            const visible=db=>db.prepare('SELECT t.user_text,r.text,r.hash FROM turns t JOIN turn_revisions r ON r.campaign=t.campaign AND r.id=t.current_revision ORDER BY t.accepted_commit').all();
            if(canonical(visible(source))!==canonical(visible(target))) fail('copy-visible-content-mismatch');
            for(const [table] of records) {
                const added=table==='adoption_decisions'?Number(!records.get(table).some(row=>row.id==='canonical-copy')):Number(['provenance','core_transitions'].includes(table));
                if(target.prepare(`SELECT count(*) n FROM ${table}`).get().n!==records.get(table).length+added) fail('copy-record-count-mismatch');
            }
            return { binding:{ campaignId:campaign,adoptionDigest,incarnation,generation,nonce },manifest:evidence,evidenceId,genesis,state:recoveryState(target) };
        });
    } finally { source.close(); target.close(); }
}

export function inspectCanonicalCopy({ file,requestId }) {
    const db=openLiveCampaignDb({ file,mode:'inspect-readonly' });
    try {
        const row=db.prepare("SELECT id,semantic FROM provenance WHERE writer='host.campaign-copy' AND json_extract(semantic,'$.requestId')=?").get(requestId);
        if(!row) fail('missing-copy-operation');
        const manifest=JSON.parse(row.semantic),{ digest:checksum,...body }=manifest;
        if(digest(body)!==checksum) fail('copy-manifest-integrity-conflict');
        const binding=new CampaignRepository(db).binding(),genesis=db.prepare('SELECT manifest FROM canonical_genesis').get();
        return { binding:Object.fromEntries(['campaignId','adoptionDigest','incarnation','generation','nonce'].map(key=>[key,binding[key]])),manifest,evidenceId:row.id,genesis:genesis?JSON.parse(genesis.manifest):null,state:recoveryState(db) };
    } finally { db.close(); }
}

export function openCopyReadiness({ file,binding,sourceDigest,evidenceId,preProof,copyProof,assertCurrent }) {
    const db=openLiveCampaignDb({ file,mode:'open-live',binding });
    try { return liveTransaction(db,()=>{
        assertCurrent(); const state=recoveryState(db),record=db.prepare("SELECT semantic FROM provenance WHERE campaign=? AND id=? AND writer='host.campaign-copy' AND origin='import'").get(binding.campaignId,evidenceId);
        const manifest=record?JSON.parse(record.semantic):null;
        for(const proof of [preProof,copyProof]) { const { digest:checksum,...body }=proof ?? {}; if(proof?.status!=='verified' || digest(body)!==checksum) fail('copy-recovery-proof-required'); }
        if(!manifest || manifest.campaignId!==binding.campaignId || manifest.sourceCampaign!==preProof.campaign || manifest.sourceArtifactDigest!==preProof.artifactDigest || manifest.sourceSemanticDigest!==preProof.semanticDigest || copyProof.campaign!==binding.campaignId || copyProof.sourceGeneration!==binding.generation || copyProof.controlGeneration!==state.control[0].control_generation || copyProof.head!==state.head.sequence) fail('copy-recovery-proof-conflict');
        const proof={ kind:'campaign-copy',evidenceId,preProof,cutoverProof:copyProof },proofDigest=digest(proof),previous=db.prepare('SELECT proof_digest FROM generation_readiness WHERE campaign=? AND generation=?').get(binding.campaignId,binding.generation);
        if(state.storage.gate==='ready') { if(previous?.proof_digest!==proofDigest) fail('copy-readiness-conflict'); return state; }
        if(state.storage.gate!=='recovery' || state.semanticDigest!==copyProof.semanticDigest) fail('stale-copy-recovery-proof');
        db.prepare('INSERT INTO generation_readiness VALUES (?,?,?,?,?,?,?,?,?)').run(binding.campaignId,binding.generation,binding.nonce,state.control[0].control_generation,sourceDigest,preProof.artifactDigest,copyProof.artifactDigest,canonical(proof),proofDigest);
        new AuthorityRepository(db,binding.campaignId).openReadiness(copyProof); assertCurrent(); return recoveryState(db);
    }); } finally { db.close(); }
}
