import { isCanonicalPreparationCommand } from '@narrative/engine/contracts/hostAcceptance';
import { canonicalAcceptanceCandidate } from '@narrative/engine/contracts/canonicalDraftLifecycle';
import { liveTransaction } from '../../db/liveCampaignDb.js';
import { CampaignRepository } from './CampaignRepository.js';
import { CanonicalRepository } from './CanonicalRepository.js';
import { DraftRepository } from './DraftRepository.js';
import { AuthorityRepository } from './AuthorityRepository.js';
import { commandSemantics } from './OutcomeRepository.js';
import { createMutationService } from './MutationRepository.js';
import { canonical,hash,fail } from './value.js';
import { legacyReplayBundle } from './LegacyReplayRepository.js';

export class AcceptanceStorageRepository {
    constructor(db,campaign,{ guardWrite=()=>{} }={}) { this.db=db; this.campaign=campaign; this.guardWrite=guardWrite; this.allocator=new CampaignRepository(db); }
    createCommand(candidate) {
        if(!this.db.inTransaction) fail('acceptance-intent-transaction-required');
        this.guardWrite();
        const authority=new AuthorityRepository(this.db,this.campaign).view('narrative-evidence');
        if(!authority.writable || !['sqlite','retired'].includes(authority.stage)) fail('core-readiness-closed');
        const message=this.db.prepare("SELECT id FROM working_message_links WHERE campaign=? AND legacy_id=? AND role='user'").get(this.campaign,candidate.sourceMessageId);
        if(!message) fail('missing-canonical-source-message');
        const source=(kind,id)=>({ type:'canonical',kind,id }),commandId=liveTransaction(this.db,()=>this.allocator.allocate('command',this.campaign));
        const command={ binding:'canonical-preparation-v1',campaignId:this.campaign,commandId,domainId:'narrative-evidence',kind:'story.accept',provenance:{ origin:'current-user-action',writerId:'host.acceptance',turn:source('turn',candidate.turnReference),message:source('message',message.id),source:source('revision',candidate.revisionId) },expectedOwner:authority.owner,expectedFormatEpoch:authority.formatEpoch,expectedVersion:{ mode:'exact',version:candidate.expectedHead },idempotency:{ mode:'command-id' },sources:[source('message',message.id)],evidence:[],payload:candidate };
        if(!isCanonicalPreparationCommand(command)) fail('invalid-canonical-preparation');
        return command;
    }
    load(lookup={}) {
        const rows=this.db.prepare("SELECT p.*,o.result AS outcome FROM acceptance_preparations p LEFT JOIN command_outcomes o ON o.campaign=p.campaign AND o.command_id=p.command_id AND o.domain='narrative-evidence' WHERE p.campaign=? AND ((p.disposition='current' AND p.status<>'acknowledged') OR p.operation_key=? OR (json_extract(p.candidate,'$.setId')=? AND json_extract(p.candidate,'$.revisionId')=?)) ORDER BY p.rowid").all(this.campaign,lookup.logicalKey ?? null,lookup.candidate?.setId ?? null,lookup.candidate?.revisionId ?? null);
        const commands=rows.flatMap(row=>{
            if(row.disposition==='displaced' && !row.outcome) fail('historical-command-displaced');
            const inputs=JSON.parse(row.inputs); if(inputs.format!=='sql-acceptance-envelope-v1') return [];
            return [{ commandId:row.command_id,logicalKey:row.operation_key,semanticRequest:inputs.publicSemantic,status:row.outcome?'completed':'pending',acknowledged:row.status==='acknowledged',sceneNumber:inputs.frozen.preparation.preview.sceneNumber,outcome:row.outcome?JSON.parse(row.outcome):null,frozen:inputs.frozen,preparation:inputs.preparation ?? {},steps:[],...(inputs.closedCommand?{ effectGroup:{ stepIds:inputs.frozen.plans.map(plan=>plan.id) } }:{}) }];
        });
        if(lookup.logicalKey || lookup.candidate) {
            const legacy=lookup.logicalKey?this.db.prepare("SELECT * FROM command_outcomes WHERE campaign=? AND domain='narrative-evidence' AND mode='command-id' AND logical_key=? AND semantic_format='legacy-story-accept-v1'").all(this.campaign,lookup.logicalKey):this.db.prepare("SELECT * FROM command_outcomes WHERE campaign=? AND semantic_format='legacy-story-accept-v1' AND json_extract(semantic,'$.command.payload.setId')=? AND json_extract(semantic,'$.command.payload.revisionId')=? LIMIT 2").all(this.campaign,lookup.candidate.setId,lookup.candidate.revisionId);
            for(const row of legacy) {
                if(hash(row.semantic)!==row.semantic_digest) fail('outcome-integrity-conflict');
                const command=JSON.parse(row.semantic).command,outcome=JSON.parse(row.result),bundleDigest=legacyReplayBundle(this.db,this.campaign,row);
                commands.push({ commandId:row.command_id,logicalKey:row.logical_key,semanticRequest:row.semantic,status:'completed',acknowledged:true,sceneNumber:outcome.sceneNumber,outcome,frozen:{ command:{ ...command,expectedOwner:'legacy-runtime',expectedFormatEpoch:row.applied_epoch },candidate:command.payload,bundleDigest },steps:[],historicalOnly:row.disposition==='displaced' });
            }
        }
        return { campaignId:this.campaign,head:new CanonicalRepository(this.db,this.campaign,this.allocator).head().token,highWater:this.db.prepare('SELECT scene_high_water FROM campaign_storage WHERE campaign=?').get(this.campaign).scene_high_water,commands };
    }
    begin(request,expectedStorage) {
        return liveTransaction(this.db,()=>{
            const existing=this.db.prepare('SELECT inputs,disposition FROM acceptance_preparations WHERE campaign=? AND operation_key=?').get(this.campaign,request.logicalKey);
            if(existing) { if(JSON.parse(existing.inputs).publicSemantic!==canonical(request.semantic)) fail('idempotency-key-reused'); if(existing.disposition==='displaced') fail('historical-command-displaced'); return; }
            this.guardWrite();
            const command=request.frozen.command;
            if(!isCanonicalPreparationCommand(command) || command.campaignId!==this.campaign) fail('invalid-canonical-preparation');
            const authority=new AuthorityRepository(this.db,this.campaign).view('narrative-evidence'),current=this.allocator.binding();
            if(!authority.writable || !['sqlite','retired'].includes(authority.stage) || authority.formatEpoch!==command.expectedFormatEpoch) fail('critical-owner-conflict');
            if(!expectedStorage || ['campaignId','incarnation','generation','nonce'].some(key=>current[key]!==expectedStorage[key])) fail('stale-storage-currentness');
            const set=new DraftRepository(this.db,this.campaign).load(command.payload.setId).set,revision=set.revisions.find(row=>row.id===set.selectedRevisionId);
            if(canonical(canonicalAcceptanceCandidate(set,revision?.text ?? ''))!==canonical(command.payload)) fail('stale-selection');
            if(command.payload.expectedHead!==new CanonicalRepository(this.db,this.campaign,this.allocator).head().token) fail('version-conflict');
            if(this.db.prepare("SELECT 1 FROM acceptance_preparations WHERE campaign=? AND disposition='current' AND status<>'acknowledged' LIMIT 1").get(this.campaign)) fail('unresolved-acceptance');
            const reservation=this.db.prepare('UPDATE campaign_storage SET scene_high_water=scene_high_water+1 WHERE campaign=? RETURNING scene_high_water').get(this.campaign).scene_high_water;
            if(reservation!==request.frozen.preparation.preview.sceneNumber) fail('stale-scene-reservation');
            const binding=this.allocator.binding(),storage={ campaignId:this.campaign,incarnation:binding.incarnation,generation:binding.generation,nonce:binding.nonce },inputs={ format:'sql-acceptance-envelope-v1',storage,publicSemantic:canonical(request.semantic),frozen:request.frozen };
            this.db.prepare("INSERT INTO acceptance_preparations(campaign,operation_key,command_id,semantic,candidate,inputs,status) VALUES (?,?,?,?,?,?,'prepared')").run(this.campaign,request.logicalKey,command.commandId,canonical(request.semantic),canonical(command.payload),canonical(inputs));
        });
    }
    closeGroup(logicalKey,{ frozen,changes,legacySteps,assertCurrent=()=>{} }) {
        return liveTransaction(this.db,()=>{
            const row=this.db.prepare('SELECT * FROM acceptance_preparations WHERE campaign=? AND operation_key=?').get(this.campaign,logicalKey) ?? fail('missing-acceptance-intent'),inputs=JSON.parse(row.inputs);
            if(row.disposition==='displaced') fail('historical-command-displaced');
            if(inputs.closedCommand) { if(canonical(inputs.frozen.plans)!==canonical(frozen.plans) || inputs.frozen.bundleDigest!==frozen.bundleDigest) fail('idempotency-key-reused'); return; }
            this.guardWrite(); assertCurrent();
            const { binding:_binding,payload:candidate,...envelope }=inputs.frozen.command;
            const command={ ...envelope,payload:{ preparationKey:logicalKey,candidate,changes,expectedSceneNumber:inputs.frozen.preparation.preview.sceneNumber,acceptedSelectionVersion:inputs.frozen.preparation.selectionVersion,...(frozen.worldmapProjection?{ worldmapProjection:frozen.worldmapProjection }:{}) } };
            const closed={ ...inputs,frozen:{ ...inputs.frozen,...frozen },closedCommand:command,legacySteps };
            this.db.prepare('UPDATE acceptance_preparations SET semantic=?,inputs=? WHERE campaign=? AND operation_key=?').run(commandSemantics(command),canonical(closed),this.campaign,logicalKey);
        });
    }
    complete(logicalKey) {
        const row=this.db.prepare('SELECT * FROM acceptance_preparations WHERE campaign=? AND operation_key=?').get(this.campaign,logicalKey) ?? fail('missing-acceptance-intent'),inputs=JSON.parse(row.inputs),command=inputs.closedCommand;
        if(!command) fail('missing-closed-acceptance');
        const trusted=new WeakSet([command]);
        return createMutationService({ db:this.db,authorize:actual=>trusted.has(actual),guardWrite:this.guardWrite }).apply(command,inputs.storage).value;
    }
    acknowledge(logicalKey,head) {
        const command=this.load({ logicalKey }).commands.find(row=>row.logicalKey===logicalKey);
        if(command?.status==='completed' && command.acknowledged) { if(command.outcome.head!==head) fail('invalid-outcome-acknowledgement'); return command.outcome; }
        const row=this.db.prepare("SELECT o.result,p.disposition FROM acceptance_preparations p JOIN command_outcomes o ON o.campaign=p.campaign AND o.command_id=p.command_id AND o.domain='narrative-evidence' WHERE p.campaign=? AND p.operation_key=?").get(this.campaign,logicalKey);
        if(!row || JSON.parse(row.result).head!==head) fail('invalid-outcome-acknowledgement');
        if(row.disposition==='displaced') return JSON.parse(row.result);
        liveTransaction(this.db,()=>this.db.prepare("UPDATE acceptance_preparations SET status='acknowledged' WHERE campaign=? AND operation_key=?").run(this.campaign,logicalKey));
        return JSON.parse(row.result);
    }
    publicationProof(logicalKey) {
        if(this.db.prepare("SELECT 1 FROM acceptance_preparations WHERE campaign=? AND operation_key=? AND disposition='displaced'").get(this.campaign,logicalKey)) fail('publication-not-current');
        const document=this.load({ logicalKey }),command=document.commands.find(row=>row.logicalKey===logicalKey);
        if(!command || command.status!=='completed') fail('publication-not-current');
        const row=this.db.prepare('SELECT inputs FROM acceptance_preparations WHERE campaign=? AND operation_key=?').get(this.campaign,logicalKey);
        if(row) {
            const inputs=JSON.parse(row.inputs),binding=this.allocator.binding();
            if(command.outcome.head!==document.head || ['incarnation','generation','nonce'].some(key=>inputs.storage[key]!==binding[key])) fail('publication-not-current');
            return { targets:inputs.legacySteps.map(step=>({ target:step.target,afterVersion:step.afterVersion })) };
        }
        const head=this.db.prepare("SELECT evidence FROM adoption_decisions WHERE campaign=? AND id='legacy-head-binding'").get(this.campaign),control=new AuthorityRepository(this.db,this.campaign).rows();
        if(!head || control.some(row=>row.first_write!==0)) fail('publication-not-current');
        const binding=JSON.parse(head.evidence);
        if(binding.sourceHead!==command.outcome.head || binding.canonicalHead!==document.head) fail('publication-not-current');
        const receipt=this.db.prepare('SELECT receipt FROM legacy_history_receipts WHERE campaign=? AND operation_key=?').get(this.campaign,logicalKey),evidence=receipt?JSON.parse(receipt.receipt):null;
        if(!Array.isArray(evidence?.targets) || !evidence.targetRegistry) fail('publication-not-current');
        const sources=this.db.prepare('SELECT source,hash FROM adoption_sources WHERE campaign=?').all(this.campaign);
        for(const target of evidence.targets) {
            const suffix=evidence.targetRegistry[target.target]; if(typeof suffix!=='string') fail('publication-not-current');
            const matches=sources.filter(source=>source.source.startsWith('campaigns/') && source.source.endsWith(suffix));
            if(matches.length>1 || (matches[0]?'sha256:'+matches[0].hash:'absent')!==target.afterVersion) fail('publication-target-conflict');
        }
        return { targets:[] };
    }
    recordPreparation(logicalKey,value) {
        return liveTransaction(this.db,()=>{
            this.guardWrite();
            if(this.db.prepare("SELECT 1 FROM acceptance_preparations WHERE campaign=? AND operation_key=? AND disposition='displaced'").get(this.campaign,logicalKey)) fail('historical-command-displaced');
            const row=this.db.prepare('SELECT inputs,status FROM acceptance_preparations WHERE campaign=? AND operation_key=?').get(this.campaign,logicalKey) ?? fail('missing-acceptance-intent'),inputs=JSON.parse(row.inputs);
            if(row.status!=='prepared' || inputs.closedCommand) fail('preparation-already-closed');
            if(inputs.preparation && canonical(inputs.preparation)!==canonical(value)) fail('worldmap-preparation-conflict');
            inputs.preparation=value;
            this.db.prepare('UPDATE acceptance_preparations SET inputs=? WHERE campaign=? AND operation_key=?').run(canonical(inputs),this.campaign,logicalKey);
            return value;
        });
    }
}
