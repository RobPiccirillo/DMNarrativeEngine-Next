import { liveTransaction } from '../../db/liveCampaignDb.js';
import { byteVersion } from '../../lib/durablePublication.js';
import { archiveEvidence } from '../../services/canonicalAdoption/history.js';
import { assertSafeLegacyOperation,closedLegacyOperationDigest } from '../../services/canonicalAdoption/legacyOperationFacts.js';
import { CampaignRepository } from './CampaignRepository.js';
import { CanonicalRepository } from './CanonicalRepository.js';
import { canonical,fail } from './value.js';
import { ShadowAcceptanceRepository } from './ShadowAcceptanceRepository.js';
import { prepareShadowMaintenanceRemainders } from './ShadowMaintenanceRemainders.js';
import { AcceptanceRepository } from './AcceptanceRepository.js';
import { retainedLegacyLifecycleBinding } from './AdoptedLegacyJournalRepository.js';

/** Candidate-only source replay. No provider, domain solver, live file write or new-owner latch. */
export class ShadowMaintenanceRepository {
    constructor(db,campaign,options={}) { this.db=db; this.campaign=campaign; this.boundary=options.boundary ?? (()=>{}); this.options=options; }
    sourceVersion(target,registry={}) {
        const row=this.db.prepare("SELECT h.commit_sequence,json_extract(v.value,'$.afterVersion') version FROM legacy_history_receipts h JOIN json_each(h.receipt,CASE WHEN h.kind='acceptance' THEN '$.targets' ELSE '$.operations' END) v WHERE h.campaign=? AND json_extract(v.value,'$.target')=? ORDER BY h.commit_sequence DESC LIMIT 1").get(this.campaign,target);
        const anchor=JSON.parse(this.db.prepare("SELECT evidence FROM adoption_decisions WHERE campaign=? AND id='legacy-head-binding'").get(this.campaign)?.evidence ?? 'null');
        const suffix={ archive:'.archive.md',index:'.archive.index.json',chapters:'.archive.chapters.json',timeline:'.timeline.json' }[target] ?? registry[target];
        const refresh=this.db.prepare('SELECT record,commit_sequence FROM shadow_refreshes WHERE campaign=? ORDER BY commit_sequence DESC LIMIT 1').get(this.campaign);
        if(refresh && (!row || refresh.commit_sequence>row.commit_sequence)) {
            const sources=JSON.parse(refresh.record).manifest.sources.filter(source=>source.path.endsWith(suffix) && source.presence==='present');
            if(sources.length>1) fail('ambiguous-shadow-source-target');
            return sources.length?'sha256:'+sources[0].hash:'absent';
        }
        if(row) return row.version;
        if(!suffix || !/^\.[a-zA-Z0-9_.-]+\.(?:json|md)$/.test(suffix)) fail('unsupported-shadow-maintenance-target');
        const sources=this.db.prepare('SELECT hash FROM adoption_sources WHERE campaign=? AND manifest=? AND substr(source,-length(?))=? LIMIT 2').all(this.campaign,anchor?.sourceManifest,suffix,suffix);
        if(sources.length>1) fail('ambiguous-shadow-source-target');
        return sources.length?'sha256:'+sources[0].hash:'absent';
    }
    defer(row,reason) {
        this.db.prepare("INSERT OR IGNORE INTO shadow_backlog(campaign,operation_key,source_digest,status,error_code) VALUES (?,?,?,'dirty',?)").run(this.campaign,'projection:'+row.operation_key,row.closed_digest,reason);
        return { status:'typed-reimport-required',operationKey:row.operation_key,reason };
    }
    projectNext() {
        return liveTransaction(this.db,()=>{
            const controls=this.db.prepare('SELECT stage,first_write FROM domain_authority WHERE campaign=?').all(this.campaign);
            if(controls.length!==6 || controls.some(row=>row.stage!=='shadow' || row.first_write)) fail('shadow-projection-not-candidate');
            if(this.db.prepare('SELECT gate FROM campaign_storage WHERE campaign=?').get(this.campaign)?.gate!=='candidate') fail('shadow-projection-frozen');
            if(this.db.prepare("SELECT 1 FROM shadow_operations WHERE campaign=? AND status='divergent' LIMIT 1").get(this.campaign)) fail('closed-shadow-operation-evidence-conflict');
            const row=this.db.prepare("SELECT * FROM shadow_operations WHERE campaign=? AND status='captured' ORDER BY ordinal LIMIT 1").get(this.campaign);
            if(!row) return { status:'idle' };
            const record=JSON.parse(row.record); assertSafeLegacyOperation(record);
            if(closedLegacyOperationDigest(record)!==row.closed_digest) fail('closed-shadow-operation-integrity-conflict');
            const existing=this.db.prepare('SELECT * FROM legacy_history_receipts WHERE campaign=? AND operation_key=?').get(this.campaign,row.operation_key);
            if(existing) {
                if(existing.kind!==row.kind || existing.before_head!==row.before_head || existing.after_head!==row.after_head) fail('shadow-projection-receipt-conflict');
                const stored=JSON.parse(existing.receipt);
                if(row.kind==='acceptance') {
                    const outcome=this.db.prepare("SELECT semantic,result FROM command_outcomes WHERE campaign=? AND logical_key=? AND semantic_format='legacy-story-accept-v1'").get(this.campaign,row.operation_key);
                    if(!outcome || outcome.semantic!==record.semanticRequest || outcome.result!==canonical(record.outcome)) return this.defer(row,'closed-operation-does-not-match-imported-receipt');
                    const { acknowledged:_ack,...receipt }=stored,expected={ logicalKey:row.operation_key,semanticRequest:record.semanticRequest,semanticDigest:record.semanticDigest,bundleDigest:record.frozen.bundleDigest ?? null,targetRegistry:record.frozen.targetRegistry,targets:record.steps.map(({ target,afterVersion })=>({ target,afterVersion })) };
                    if(canonical(receipt)!==canonical(expected)) return this.defer(row,'closed-operation-does-not-match-imported-receipt');
                } else {
                    const expected={ format:record.format,generation:record.generation,affectedScenes:record.affectedScenes,operations:record.operations.map(({ target,beforeVersion,afterVersion })=>({ target,beforeVersion,afterVersion })) };
                    if(canonical(stored)!==canonical(expected)) return this.defer(row,'closed-operation-does-not-match-imported-receipt');
                }
                this.db.prepare("UPDATE shadow_operations SET status='projected' WHERE campaign=? AND operation_key=?").run(this.campaign,row.operation_key);
                return { status:'already-projected',operationKey:row.operation_key };
            }
            const anchor=JSON.parse(this.db.prepare("SELECT evidence FROM adoption_decisions WHERE campaign=? AND id='legacy-head-binding'").get(this.campaign)?.evidence ?? 'null');
            const ownerAnchor=retainedLegacyLifecycleBinding(this.db,this.campaign),latestReceipt=this.db.prepare('SELECT after_head,commit_sequence FROM legacy_history_receipts WHERE campaign=? ORDER BY commit_sequence DESC LIMIT 1').get(this.campaign);
            const sourceHead=ownerAnchor && (!latestReceipt || latestReceipt.commit_sequence<=(ownerAnchor.canonicalSequence ?? 0))?ownerAnchor.sourceHead:latestReceipt?.after_head ?? anchor?.sourceHead;
            if(sourceHead!==row.before_head) return this.defer(row,'shadow-projection-source-head-gap');
            if(row.kind==='acceptance') return new ShadowAcceptanceRepository(this.db,this.campaign,this.options).project(row,record,{ defer:(value,reason)=>this.defer(value,reason),sourceVersion:target=>this.sourceVersion(target,record.frozen.targetRegistry) });
            if(record.status!=='completed' || record.format!=='legacy-archive-maintenance-v1' || record.beforeHead!==row.before_head || record.afterHead!==row.after_head || !Number.isSafeInteger(record.generation) || record.generation<1 || !Array.isArray(record.operations) || !record.operations.length || new Set(record.operations.map(operation=>operation.target)).size!==record.operations.length || !Array.isArray(record.affectedScenes)) fail('invalid-closed-shadow-maintenance');
            for(const operation of record.operations) {
                if(!['archive','index','chapters','timeline'].includes(operation.target)) fail('unsupported-shadow-maintenance-target');
                const bytes=operation.afterBase64===null?null:Buffer.from(operation.afterBase64,'base64');
                if(byteVersion(bytes)!==operation.afterVersion) fail('shadow-maintenance-after-version-conflict');
                if(this.sourceVersion(operation.target)!==operation.beforeVersion) return this.defer(row,'unrecorded-source-save-requires-typed-reimport');
            }
            const archive=record.operations.find(operation=>operation.target==='archive'),index=this.db.prepare("SELECT count(*) n FROM legacy_history_receipts WHERE campaign=? AND kind='maintenance'").get(this.campaign).n;
            const after=archive?archiveEvidence(archive.afterBase64===null?Buffer.alloc(0):Buffer.from(archive.afterBase64,'base64'),'acceptance:maintenance/'+index):null;
            const current=this.db.prepare('SELECT a.display_alias scene,t.id,t.user_text,t.current_revision,r.text FROM turns t JOIN turn_scene_aliases a ON a.campaign=t.campaign AND a.turn_id=t.id JOIN turn_revisions r ON r.campaign=t.campaign AND r.id=t.current_revision WHERE t.campaign=? AND t.tombstone=0 ORDER BY t.accepted_commit').all(this.campaign);
            const affected=new Set(record.affectedScenes);
            if(affected.size!==record.affectedScenes.length || record.affectedScenes.some(scene=>typeof scene!=='string' || !/^\d+$/.test(scene))) fail('invalid-shadow-maintenance-scenes');
            if(!after && affected.size || [...affected].some(scene=>!current.some(turn=>turn.scene===scene))) return this.defer(row,'unknown-maintained-scene-requires-typed-reimport');
            if(after) {
                if([...after.keys()].some(scene=>!current.some(turn=>turn.scene===scene))) return this.defer(row,'new-maintained-scene-requires-typed-reimport');
                for(const turn of current) if(!affected.has(turn.scene)) {
                    const value=after.get(turn.scene);
                    if(!value || value.user!==turn.user_text || value.story!==turn.text) return this.defer(row,'unrecorded-maintained-wording-requires-typed-reimport');
                }
            }
            const allocator=new CampaignRepository(this.db),story=new CanonicalRepository(this.db,this.campaign,allocator),changes=[],sequence=allocator.nextCommit(this.campaign,'maintenance');
            const captured=this.options.remainderSnapshot?.() ?? this.options;
            if(captured.remainders && typeof captured.makeLegacyStep==='function') {
                const after=prepareShadowMaintenanceRemainders({ db:this.db,campaign:this.campaign,record,remainders:captured.remainders });
                new AcceptanceRepository(this.db,this.campaign).commitEffects({ commandId:'shadow:'+row.operation_key },{ inputs:canonical({ legacySteps:[captured.makeLegacyStep(after)] }) });
            }
            if(after) for(const turn of current.filter(turn=>affected.has(turn.scene))) {
                const value=after.get(turn.scene);
                if(!value) changes.push(story.remove({ turn:turn.id,expectedRevision:turn.current_revision,operationKey:row.operation_key+':'+turn.scene,sequence }));
                else if(value.user!==turn.user_text || value.story!==turn.text) changes.push(story.maintain({ turn:turn.id,expectedRevision:turn.current_revision,userText:value.user,text:value.story,operationKey:row.operation_key+':'+turn.scene,lineageOperationKey:row.operation_key,sourceFamily:'acceptance',sourceLocator:value.source+':'+value.locator,sequence }));
            }
            this.boundary('narrative');
            const provenance=allocator.allocate('evidence',this.campaign),changeSet=allocator.allocate('change-set',this.campaign),head=story.head().token;
            const receipt={ format:record.format,generation:record.generation,affectedScenes:record.affectedScenes,operations:record.operations.map(({ target,beforeVersion,afterVersion })=>({ target,beforeVersion,afterVersion })) };
            this.db.prepare('INSERT INTO legacy_history_receipts VALUES (?,?,?,?,?,?,?,?)').run(this.campaign,row.operation_key,'maintenance',row.before_head,row.after_head,sequence,'$/maintenance/'+index,canonical(receipt));
            this.boundary('receipt');
            this.db.prepare('INSERT INTO provenance VALUES (?,?,?,?,?,?)').run(this.campaign,provenance,sequence,'migration','host.shadow-maintenance',canonical({ operationKey:row.operation_key,sourceVersion:row.source_version,closedDigest:row.closed_digest }));
            this.db.prepare('INSERT INTO change_sets VALUES (?,?,?,?,?)').run(this.campaign,changeSet,sequence,null,provenance);
            for(const change of changes) this.db.prepare('INSERT INTO change_set_records VALUES (?,?,?,?,?,?)').run(this.campaign,changeSet,'narrative-evidence',change.id,change.token,change.id);
            this.boundary('provenance');
            this.db.prepare("INSERT INTO dirty_artifacts(campaign,kind,artifact_key,source_commit,source_version) VALUES (?,'compatibility-export','campaign',?,?) ON CONFLICT(campaign,kind,artifact_key) DO UPDATE SET source_commit=excluded.source_commit,source_version=excluded.source_version").run(this.campaign,sequence,head);
            this.boundary('dirty');
            this.db.prepare("UPDATE shadow_operations SET status='projected',projected_commit=? WHERE campaign=? AND operation_key=?").run(sequence,this.campaign,row.operation_key);
            this.boundary('before-commit');
            return { status:'projected',operationKey:row.operation_key,head,changeSet,remainderReconciliationRequired:true };
        });
    }
}
