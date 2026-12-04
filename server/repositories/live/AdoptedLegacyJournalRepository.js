import { isLegacyAcceptanceCommand } from '@narrative/engine/contracts/legacyAcceptance';
import { liveTransaction,openLiveCampaignDb } from '../../db/liveCampaignDb.js';
import { BackupRepository } from './BackupRepository.js';
import { AuthorityRepository } from './AuthorityRepository.js';
import { CampaignRepository } from './CampaignRepository.js';
import { assertSafeLegacyOperation } from '../../services/canonicalAdoption/legacyOperationFacts.js';
import { canonical,digest,hash,fail } from './value.js';
import { parseStrictJson } from '../../lib/durablePublication.js';
import { verifyLegacyAcceptanceDocument } from '../../services/legacyAcceptanceJournal.js';

function sourceOrder(template,value) {
    if(Array.isArray(value)) return value.map((item,index)=>sourceOrder(template?.[index],item));
    if(value===null || typeof value!=='object') return value;
    const keys=template && typeof template==='object'?Object.keys(template):[];
    return Object.fromEntries([...new Set([...keys,...Object.keys(value)])].filter(key=>Object.hasOwn(value,key)).map(key=>[key,sourceOrder(template?.[key],value[key])]));
}

/** The P3 file protocol with its operational journal in SQL. Outcome rows alone own results. */
export class AdoptedLegacyJournalRepository {
    constructor(db,campaign,{ guardWrite=()=>{} }={}) { this.db=db; this.campaign=campaign; this.guardWrite=guardWrite; this.versions=new WeakMap(); }
    owner() {
        const rows=new AuthorityRepository(this.db,this.campaign).rows();
        if(rows.some(row=>!['legacy','shadow'].includes(row.stage) || row.owner!=='legacy-runtime' || row.first_write)) fail('adopted-legacy-owner-required');
        return rows[0];
    }
    assertWritable() {
        const owner=this.owner();
        if(['frozen','recovery'].includes(new CampaignRepository(this.db).binding().gate)) fail('core-readiness-closed');
        return owner;
    }
    control() { return this.db.prepare('SELECT * FROM adopted_legacy_control WHERE campaign=?').get(this.campaign) ?? fail('missing-adopted-legacy-control'); }
    outcome(key) { return this.db.prepare("SELECT * FROM command_outcomes WHERE campaign=? AND domain='narrative-evidence' AND logical_key=? AND semantic_format='legacy-story-accept-v1'").get(this.campaign,key); }
    safe(record) { assertSafeLegacyOperation(record); }
    bootstrapAbsent(sourceManifest) {
        return liveTransaction(this.db,()=>{
            this.owner();
            if(this.db.prepare('SELECT 1 FROM adopted_legacy_control WHERE campaign=?').get(this.campaign)) fail('adopted-legacy-already-initialized');
            const latest=this.db.prepare('SELECT action,source_digest FROM core_transitions WHERE campaign=? ORDER BY generation DESC LIMIT 1').get(this.campaign);
            const row=this.db.prepare('SELECT source_seal FROM shadow_verifications WHERE campaign=? AND source_seal IS NOT NULL ORDER BY ordinal DESC LIMIT 1').get(this.campaign);
            const seal=row?JSON.parse(row.source_seal):null;
            const manifest=seal?.manifest,{ digest:checksum,...body }=manifest ?? {};
            if(latest?.action!=='rollback' || latest.source_digest!==sourceManifest || checksum!==sourceManifest || digest(body)!==checksum || seal.head!==null || !['drafts','acceptance'].every(family=>body.sources.filter(source=>source.family===family && source.presence==='missing').length===1)) fail('rollback-absent-lifecycle-proof-required');
            const binding=new CampaignRepository(this.db).binding(),opaque=()=>this.db.prepare('SELECT lower(hex(randomblob(16))) value').get().value;
            const instance=opaque(),head='legacy-head:'+opaque(),token='adopted-legacy-storage-v1:'+digest({ campaign:this.campaign,incarnation:binding.incarnation,generation:binding.generation,nonce:binding.nonce,epoch:this.owner().epoch });
            const highWater=this.db.prepare('SELECT scene_high_water FROM campaign_storage WHERE campaign=?').get(this.campaign).scene_high_water;
            this.db.prepare('INSERT INTO adopted_legacy_control VALUES (?,?,?,?,?,0,1,?,0)').run(this.campaign,instance,token,head,highWater,sourceManifest);
            this.anchor(sourceManifest,{ schemaVersion:1,campaignInstance:instance,generation:0,head,highWater,commands:[] },token);
            return { instance,head,highWater,storageToken:token };
        });
    }
    bootstrap(sourceBytes,sourceManifest) {
        return liveTransaction(this.db,()=>{
            this.owner();
            const existingControl=this.db.prepare('SELECT * FROM adopted_legacy_control WHERE campaign=?').get(this.campaign);
            if(existingControl && this.db.prepare('SELECT 1 FROM legacy_owner_anchors WHERE campaign=? AND epoch=?').get(this.campaign,this.owner().epoch)) fail('adopted-legacy-already-initialized');
            const latest=this.db.prepare('SELECT action,source_digest FROM core_transitions WHERE campaign=? ORDER BY generation DESC LIMIT 1').get(this.campaign);
            const anchor=this.db.prepare("SELECT evidence FROM adoption_decisions WHERE campaign=? AND id='legacy-head-binding'").get(this.campaign);
            const evidence=anchor?JSON.parse(anchor.evidence):null;
            const seals=this.db.prepare('SELECT v.source_seal,o.fingerprint,o.source_head FROM shadow_verifications v JOIN shadow_observations o ON o.campaign=v.campaign AND o.ordinal=v.observation WHERE v.campaign=? AND v.source_seal IS NOT NULL ORDER BY v.ordinal DESC').all(this.campaign).map(row=>({ ...JSON.parse(row.source_seal),fingerprint:row.fingerprint,sourceHead:row.source_head }));
            if(/^[a-f0-9]{64}$/.test(latest?.source_digest ?? '') && sourceManifest!==latest.source_digest) fail('rollback-final-source-mismatch');
            const final=seals.find(seal=>seal.manifest.digest===sourceManifest && latest?.source_digest===sourceManifest);
            if(final) { const { digest:checksum,...body }=final.manifest; if(digest(body)!==checksum || digest([body.sources,body.objects])!==final.fingerprint || final.head!==final.sourceHead) fail('rollback-final-source-seal-mismatch'); }
            const sources=final?final.manifest.sources.filter(row=>row.family==='acceptance' && row.presence==='present'):this.db.prepare("SELECT * FROM adoption_sources WHERE campaign=? AND manifest=? AND source LIKE 'campaigns/%.acceptance.json'").all(this.campaign,sourceManifest);
            if(!Buffer.isBuffer(sourceBytes) || sources.length!==1 || hash(sourceBytes)!==sources[0].hash || sourceBytes.length!==sources[0].bytes) fail('rollback-source-journal-bytes-mismatch');
            const document=parseStrictJson(sourceBytes);
            verifyLegacyAcceptanceDocument(document,document?.campaignInstance);
            if(latest?.action!=='rollback' || !document || document.schemaVersion!==1 || !document.campaignInstance || (!final && evidence?.sourceManifest!==sourceManifest) || document.head!==(final?.head ?? evidence?.sourceHead) || document.commands.some(row=>row.status!=='completed' || !row.acknowledged) || document.maintenance?.some(row=>row.status!=='completed')) fail('rollback-source-journal-mismatch');
            const binding=new CampaignRepository(this.db).binding(),token='adopted-legacy-storage-v1:'+digest({ campaign:this.campaign,incarnation:binding.incarnation,generation:binding.generation,nonce:binding.nonce,epoch:this.owner().epoch });
            const highWater=this.db.prepare('SELECT scene_high_water FROM campaign_storage WHERE campaign=?').get(this.campaign).scene_high_water;
            if(existingControl) {
                if(existingControl.instance!==document.campaignInstance || existingControl.head!==document.head || existingControl.high_water!==document.highWater || existingControl.journal_generation!==document.generation || this.db.prepare('SELECT count(*) n FROM adopted_legacy_commands WHERE campaign=?').get(this.campaign).n!==document.commands.length) fail('rollback-retained-legacy-journal-conflict');
            } else this.db.prepare('INSERT INTO adopted_legacy_control VALUES (?,?,?,?,?,?,1,?,0)').run(this.campaign,document.campaignInstance,token,document.head,Math.max(document.highWater,highWater),document.generation,sourceManifest);
            for(const command of document.commands) {
                const outcome=this.outcome(command.logicalKey);
                if(!outcome || outcome.semantic!==command.semanticRequest || outcome.result!==canonical(command.outcome)) fail('rollback-history-outcome-mismatch');
                const { outcome:_outcome,...record }=command; this.safe(record);
                const previous=this.db.prepare('SELECT record FROM adopted_legacy_commands WHERE campaign=? AND operation_key=?').get(this.campaign,command.logicalKey);
                if(previous) { if(canonical(JSON.parse(previous.record))!==canonical(record)) fail('rollback-retained-legacy-command-conflict'); }
                else this.db.prepare('INSERT INTO adopted_legacy_commands VALUES (?,?,?,?,?,?,?)').run(this.campaign,command.logicalKey,command.commandId,command.status,Number(command.acknowledged),command.semanticDigest,JSON.stringify(record));
            }
            const lineage=this.db.prepare("SELECT evidence FROM adoption_decisions WHERE campaign=? AND id='legacy-lifecycle-binding'").get(this.campaign);
            const draftToken=existingControl?retainedLegacyLifecycleBinding(this.db,this.campaign)?.storageToken:lineage?JSON.parse(lineage.evidence).storageToken:null;
            if(typeof draftToken!=='string' || !draftToken) fail('missing-legacy-source-draft-scope');
            if(existingControl) this.db.prepare('UPDATE adopted_legacy_control SET storage_token=?,source_digest=?,version=version+1 WHERE campaign=?').run(token,sourceManifest,this.campaign);
            this.anchor(sourceManifest,document,draftToken);
            return { instance:document.campaignInstance,storageToken:token };
        });
    }
    anchor(sourceManifest,document,draftToken) {
        if(!this.db.inTransaction) fail('legacy-owner-anchor-transaction-required');
        const owner=this.owner(),head=this.db.prepare('SELECT sequence FROM canonical_head WHERE campaign=?').get(this.campaign);
        verifyLegacyAcceptanceDocument(document,document.campaignInstance);
        this.db.prepare('INSERT INTO legacy_owner_anchors VALUES (?,?,?,?,?,?,?,?)').run(this.campaign,owner.epoch,owner.control_generation,sourceManifest,document.head,head.sequence,draftToken,JSON.stringify(document));
    }
    load(lookup={}) {
        this.owner(); const control=this.control();
        const rows=this.db.prepare("SELECT * FROM adopted_legacy_commands WHERE campaign=? AND (status<>'completed' OR acknowledged=0 OR operation_key=? OR (json_extract(record,'$.frozen.candidate.setId')=? AND json_extract(record,'$.frozen.candidate.revisionId')=?)) ORDER BY rowid").all(this.campaign,lookup.logicalKey ?? null,lookup.candidate?.setId ?? null,lookup.candidate?.revisionId ?? null);
        return this.document(rows,control);
    }
    sourceDocument() {
        const owner=this.owner(),control=this.control(),rows=this.db.prepare('SELECT * FROM adopted_legacy_commands WHERE campaign=? ORDER BY rowid').all(this.campaign);
        const document=this.document(rows,control);
        verifyLegacyAcceptanceDocument(document,control.instance);
        if(document.commands.some(row=>row.status!=='completed' || !row.acknowledged)) fail('acceptance-recovery-required');
        for(const command of document.commands) {
            const outcome=this.outcome(command.logicalKey),epoch=command.frozen.command.expectedFormatEpoch;
            if(outcome.applied_owner!=='legacy-runtime' || outcome.applied_epoch!==epoch || !Number.isSafeInteger(epoch) || epoch<1 || epoch>owner.epoch) fail('legacy-source-owner-epoch-conflict');
        }
        return document;
    }
    document(rows,control) {
        const anchor=this.db.prepare('SELECT journal FROM legacy_owner_anchors WHERE campaign=? ORDER BY epoch DESC LIMIT 1').get(this.campaign);
        const original=anchor?JSON.parse(anchor.journal):null;
        const originals=new Map((original?.commands ?? []).map(record=>[record.logicalKey,record]));
        const commands=rows.map(row=>{
            const record=JSON.parse(row.record); if(hash(record.semanticRequest)!==row.semantic_digest) fail('legacy-journal-integrity-conflict');
            const outcome=this.outcome(row.operation_key);
            if(record.status==='completed') { if(!outcome || hash(outcome.semantic)!==outcome.semantic_digest) fail('missing-legacy-command-outcome'); record.outcome=JSON.parse(outcome.result); }
            else if(outcome) fail('legacy-command-disposition-conflict');
            // Closed source facts retain serialization order. SQL owns the
            // outcome value; the sealed anchor supplies only its original slot.
            const source=originals.get(row.operation_key);
            return source?sourceOrder(source,record):record;
        });
        const document={ schemaVersion:1,campaignInstance:control.instance,generation:control.journal_generation,head:control.head,highWater:control.high_water,commands };
        if(original?.maintenance!==undefined) document.maintenance=original.maintenance;
        this.versions.set(document,control.version); return document;
    }
    publish(document) {
        return liveTransaction(this.db,()=>{
            const owner=this.assertWritable(),control=this.control();
            if(this.versions.get(document)!==control.version || document.campaignInstance!==control.instance) fail('legacy-journal-version-conflict');
            this.guardWrite();
            for(const command of document.commands) {
                const { outcome:result,...record }=command; this.safe(record);
                if(hash(command.semanticRequest)!==command.semanticDigest) fail('semantic-request-digest-conflict');
                const previous=this.db.prepare('SELECT record FROM adopted_legacy_commands WHERE campaign=? AND operation_key=?').get(this.campaign,command.logicalKey),old=previous?JSON.parse(previous.record):null;
                if(old && old.semanticRequest!==command.semanticRequest) fail('idempotency-key-reused');
                if(old && (old.commandId!==record.commandId || old.resultingHead!==record.resultingHead || old.sceneNumber!==record.sceneNumber || canonical(old.frozen.command)!==canonical(record.frozen.command))) fail('immutable-legacy-command-identity');
                if(!old) {
                    const frozen=command.frozen.command,{ expectedOwner:_owner,expectedFormatEpoch:_epoch,...semanticCommand }=frozen;
                    if(!isLegacyAcceptanceCommand(frozen) || frozen.campaignInstance!==control.instance || frozen.expectedFormatEpoch!==owner.epoch || frozen.provenance.origin!=='current-user-action' || frozen.provenance.writerId!=='host.acceptance' || canonical(JSON.parse(command.semanticRequest).command)!==canonical(semanticCommand) || command.logicalKey!==`${control.instance}/narrative-evidence/command-id/${command.commandId}` || frozen.commandId!==command.commandId) fail('unauthorized-adopted-legacy-command');
                } else if(old.status==='completed') {
                    const stable=value=>{ const { acknowledged:_ack,derivedRecall:_recall,...rest }=value; return rest; };
                    if(canonical(stable(old))!==canonical(stable(record)) || old.acknowledged && !record.acknowledged) fail('completed-legacy-command-immutable');
                }
                if(record.status==='completed') {
                    if(!result || result.head!==record.resultingHead || result.sceneNumber!==record.sceneNumber || record.steps.some(step=>step.status!=='applied')) fail('invalid-legacy-outcome');
                    const existing=this.outcome(command.logicalKey);
                    if(existing) { if(existing.semantic!==command.semanticRequest || existing.result!==canonical(result)) fail('idempotency-key-reused'); }
                    else {
                        const frozen=command.frozen.command;
                        this.db.prepare('INSERT INTO command_outcomes VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)').run(this.campaign,'narrative-evidence',frozen.idempotency.mode,command.logicalKey,command.commandId,'legacy-story-accept-v1',command.semanticRequest,command.semanticDigest,canonical(result),result.head,'legacy-runtime',owner.epoch,'current');
                        this.db.prepare('INSERT INTO command_aliases VALUES (?,?,?,?,?)').run(this.campaign,command.logicalKey,'narrative-evidence',frozen.idempotency.mode,command.logicalKey);
                    }
                }
                // Field-patch values retain insertion order: P3 verifies exact serialized after bytes.
                if(!old || canonical(old)!==canonical(record)) this.db.prepare('INSERT INTO adopted_legacy_commands VALUES (?,?,?,?,?,?,?) ON CONFLICT(campaign,operation_key) DO UPDATE SET status=excluded.status,acknowledged=excluded.acknowledged,record=excluded.record').run(this.campaign,command.logicalKey,command.commandId,record.status,Number(record.acknowledged),command.semanticDigest,JSON.stringify(record));
            }
            this.db.prepare('UPDATE adopted_legacy_control SET head=?,high_water=?,journal_generation=?,version=version+1 WHERE campaign=? AND version=?').run(document.head,document.highWater,document.generation,this.campaign,control.version);
        });
    }
    persistence(lookup={}) { return Object.freeze({ load:()=>this.load(lookup),publish:document=>this.publish(document) }); }
}

/** Read-only source evidence from the exact retained legacy-owner generation.
 * The host supplies the descriptor; no gameplay handle leaves this boundary. */
export function readRetainedLegacySource({ file,binding }) {
    const db=openLiveCampaignDb({ file,mode:'inspect-readonly',binding });
    try {
        if(db.prepare("SELECT 1 FROM adopted_legacy_file_intents WHERE campaign=? AND status='pending' LIMIT 1").get(binding.campaignId)) fail('legacy-file-recovery-required');
        const store=new AdoptedLegacyJournalRepository(db,binding.campaignId),document=store.sourceDocument(),control=store.control();
        return { journal:Buffer.from(JSON.stringify(document)),head:control.head,version:control.version,fileVersion:control.file_version,legacyEpochs:[...new Set([1,store.owner().epoch,...document.commands.map(row=>row.frozen.command.expectedFormatEpoch)])].sort((a,b)=>a-b),assetSource:new BackupRepository(db).restoredAssetSource() };
    } finally { db.close(); }
}

export function retainedLegacyLifecycleBinding(db,campaign) {
    const control=db.prepare('SELECT instance FROM adopted_legacy_control WHERE campaign=?').get(campaign);
    if(!control) return null;
    const anchor=db.prepare('SELECT * FROM legacy_owner_anchors WHERE campaign=? ORDER BY epoch DESC LIMIT 1').get(campaign);
    const original=anchor?JSON.parse(anchor.journal):null;
    if(!anchor || original.campaignInstance!==control.instance || original.head!==anchor.source_head) fail('missing-legacy-owner-source-anchor');
    return { campaignInstance:control.instance,storageToken:anchor.draft_token,sourceHead:anchor.source_head,canonicalSequence:anchor.canonical_sequence,epoch:anchor.epoch,sourceManifest:anchor.source_manifest };
}
