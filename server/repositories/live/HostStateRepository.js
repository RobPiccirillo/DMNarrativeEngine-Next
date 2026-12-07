import { liveTransaction } from '../../db/liveCampaignDb.js';
import { preparePlayerFieldWrite,preparePresenceFieldWrite } from '../../services/canonicalAuthority/coreFieldAdapter.js';
import { assertLegacyRemainder } from '../../services/canonicalAuthority/remainderFields.js';
import { createHostRecordFields } from './HostRecordFields.js';
import { CampaignRepository } from './CampaignRepository.js';
import { CanonicalRepository } from './CanonicalRepository.js';
import { AuthorityRepository } from './AuthorityRepository.js';
import { DraftRepository } from './DraftRepository.js';
import { createMutationService } from './MutationRepository.js';
import { MESSAGE_CORE_FIELDS } from './CoreSplitRepository.js';
import { strip,legacyInventoryLines } from '../../services/canonicalAdoption/fields.js';
import { canonical,fail } from './value.js';
import { assertSafeCanonicalInput } from '../../services/canonicalAdoption/source.js';
import { legacyOperationOutcome,hostOperationOutcome } from './LegacyOperationOutcomeRepository.js';

export class HostStateRepository {
    constructor(db,campaign,{ guardWrite=()=>{} }={}) { this.db=db; this.campaign=campaign; this.guardWrite=guardWrite; this.allocator=new CampaignRepository(db); }
    version() {
        const head=new CanonicalRepository(this.db,this.campaign,this.allocator).head(),state=this.db.prepare('SELECT lifecycle_version,state_version FROM campaign_storage WHERE campaign=?').get(this.campaign);
        return `state-v1:${head.version}:${state.lifecycle_version}:${state.state_version}`;
    }
    historical(request) {
        const legacy=legacyOperationOutcome(this.db,this.campaign,{ key:'legacy-state-save:'+request.requestId,format:'legacy-state-save-v1',request }); if(legacy) return legacy;
        return hostOperationOutcome(this.db,this.campaign,{ key:'state-save:'+request.requestId,writer:'host.checked-state-save',request });
    }
    save(request,inputs) { return liveTransaction(this.db,()=>this.saveInTransaction(request,inputs)); }
    saveInTransaction(request,{ previous,remainders,storage,expectedVersion,makeLegacyStep,assertResidualCurrent,messageOrdinalOffset=0 }) {
        if(!request || Object.keys(request).some(key=>!['requestId','state'].includes(key)) || typeof request.requestId!=='string' || !/^[a-f0-9-]{36}$/.test(request.requestId) || !request.state?.context || !Array.isArray(request.state.messages)) fail('invalid-checked-state-save');
        assertSafeCanonicalInput(request);
        const historical=this.historical(request); if(historical) return historical;
        this.guardWrite();
        const { after,operations }=this.prepare({ incoming:request.state,previous,remainders,messageOrdinalOffset });
        const authority=new AuthorityRepository(this.db,this.campaign).view('identity-control'),command={ campaignId:this.campaign,commandId:liveTransaction(this.db,()=>this.allocator.allocate('command',this.campaign)),domainId:'identity-control',kind:'state.save',provenance:{ origin:'deterministic-engine',writerId:'host.checked-state-save' },expectedOwner:authority.owner,expectedFormatEpoch:authority.formatEpoch,expectedVersion:{ mode:'exact',version:expectedVersion },idempotency:{ mode:'caller-key',key:'state-save:'+request.requestId },payload:{ operations,legacySteps:[makeLegacyStep(after)],hostRequest:request } };
        const trusted=new WeakSet([command]);
        return createMutationService({ db:this.db,authorize:actual=>trusted.has(actual),guardWrite:()=>{ this.guardWrite(); assertResidualCurrent(); } }).apply(command,storage);
    }
    prepare({ incoming,previous,remainders,acceptingMessageIds=[],additionalMessageLinks=[],records=createHostRecordFields(this.db,this.campaign),messageOrdinalOffset=0 }) {
        const hidden=this.db.prepare('SELECT m.legacy_id,m.ordinal,m.role FROM accepted_message_links m JOIN turns t ON t.campaign=m.campaign AND t.id=m.turn_id WHERE m.campaign=? AND m.ordinal>=? AND t.tombstone=1 ORDER BY m.ordinal').all(this.campaign,messageOrdinalOffset);
        const expand=state=>{
            const messages=[...state.messages];
            for(const row of hidden) {
                if(messages.some(message=>message.id===row.legacy_id) || row.ordinal-messageOrdinalOffset>messages.length) fail('tombstoned-message-write-rejected');
                messages.splice(row.ordinal-messageOrdinalOffset,0,{ id:row.legacy_id,role:row.role,content:'' });
            }
            return { ...state,messages };
        };
        if(hidden.length) { incoming=expand(incoming); previous=expand(previous); }
        const read=records.read,after=structuredClone(remainders),operations=records.operations;
        const context={ ...previous.context,...incoming.context };
        if(previous.context.playerCharacter && Object.hasOwn(incoming,'playerCreationTemplate')) fail('profile-template-requires-no-player');
        const template=incoming.playerCreationTemplate ?? previous.playerCreationTemplate;
        if(template!==undefined && (!template || Object.keys(template).some(key=>key!=='hp') || !template.hp || Object.keys(template.hp).some(key=>!['current','max'].includes(key)) || !Number.isFinite(template.hp.current) || !Number.isFinite(template.hp.max) || template.hp.current<0 || template.hp.current>template.hp.max)) fail('invalid-player-profile-template');
        if(!context.playerCharacter && template && context.characterProfileData?.hp!==undefined) {
            if(canonical(context.characterProfileData.hp)!==canonical(template.hp)) fail('player-profile-template-mirror-conflict');
            context.characterProfileData=strip(context.characterProfileData,['hp']);
        }
        let playerBefore=previous.context;
        if(!previous.context.playerCharacter && previous.playerCreationTemplate) playerBefore={ ...previous.context,characterProfileData:strip(previous.context.characterProfileData ?? {},['hp']) };
        if(!previous.context.playerCharacter && context.playerCharacter) {
            records.entityRows('pc',[],[context.playerCharacter]);
            records.adoptPlayerInventory(previous.context.inventoryItems ?? [],context.inventoryItems ?? []);
            playerBefore={ ...playerBefore,playerCharacter:context.playerCharacter };

        }
        const player=preparePlayerFieldWrite({ before:playerBefore,after:context,read });
        if(['playerCharacter','npcLedger','locationLedger','enemyInstances','modTables'].some(key=>Object.hasOwn(incoming,key)) || incoming.characterProfileData?.hp!==undefined || context.onStageNpcIds!==undefined) fail('unreviewed-critical-mirror');
        const inventoryProjection=remainders['host.compatibility']?.inventory==='legacy-lines-v1' || Boolean(this.db.prepare("SELECT 1 FROM legacy_core_layout WHERE campaign=? AND family='state' AND locator='context' AND json_extract(binding,'$.inventoryTextProjection')=1").get(this.campaign));
        const generatedInventory=typeof context.inventory==='string' && context.inventory.length>0 && context.inventory===legacyInventoryLines(context.inventoryItems ?? []);
        if(inventoryProjection && !Object.hasOwn(incoming.context,'inventory')) delete context.inventory;
        if(context.inventory!==undefined && context.inventory!=='' && context.inventory!==null && !generatedInventory) fail('unclassified-legacy-inventory-text');
        if(Object.hasOwn(incoming,'inventoryItems') && canonical(incoming.inventoryItems)!==canonical(context.inventoryItems ?? [])) fail('conflicting-inventory-mirror');
        operations.push(...player.operations,...preparePresenceFieldWrite({ before:previous.context,after:context,beforeOnStage:previous.onStageNpcIds,afterOnStage:incoming.onStageNpcIds,read }));
        const inventoryRemainders=records.itemRows(previous.context.inventoryItems ?? [],context.inventoryItems ?? []);
        const residualContext={ ...remainders.state.context,...strip(context,['currentPlaceId','currentFeature','inventoryItems','inventory']) };
        if(context.playerCharacter) residualContext.playerCharacter=player.playerRemainder;
        if(Object.hasOwn(context,'characterProfileData')) {
            const previousProfile=remainders.state.context.characterProfileData ?? {};
            residualContext.characterProfileData={ ...previousProfile,...player.profileRemainder };
            if(context.playerCharacter) delete residualContext.characterProfileData.name;
            if(previousProfile.hp || player.profileRemainder.hp) residualContext.characterProfileData.hp={ ...previousProfile.hp,...player.profileRemainder.hp };
        }

        residualContext.inventoryRemainders=inventoryRemainders;
        const links=[...this.db.prepare('SELECT legacy_id,ordinal FROM accepted_message_links WHERE campaign=? AND ordinal>=?').all(this.campaign,messageOrdinalOffset),...this.db.prepare('SELECT legacy_id,ordinal FROM working_message_links WHERE campaign=? AND ordinal>=?').all(this.campaign,messageOrdinalOffset)];
        for(const link of additionalMessageLinks) {
            if(typeof link.legacy_id!=='string' || !Number.isSafeInteger(link.ordinal) || link.ordinal<0 || links.some(row=>row.legacy_id===link.legacy_id || row.ordinal===link.ordinal) || !acceptingMessageIds.includes(link.legacy_id)) fail('invalid-accepting-message-link');
            links.push(link);
        }
        for(const link of links) if(incoming.messages[link.ordinal-messageOrdinalOffset]?.id!==link.legacy_id) fail('canonical-message-order-requires-command');
        const protectedFields=MESSAGE_CORE_FIELDS.filter(key=>!['id','role','content','displayContent'].includes(key));
        const messages=incoming.messages.map((message,index)=>{
            if(!message || typeof message.id!=='string' || typeof message.content!=='string') fail('invalid-checked-message');
            const link=links.find(row=>row.legacy_id===message.id);
            if(hidden.some(row=>row.legacy_id===message.id)) return structuredClone(remainders.state.messages[messageOrdinalOffset+index]);
            if(!link) {
                if(protectedFields.some(key=>Object.hasOwn(message,key)) || Object.hasOwn(message,'swipeSet') || Object.hasOwn(message,'swipeActiveIndex')) fail('unbound-draft-marker');
                return structuredClone(message);
            }
            const original=previous.messages[index];
            if(message.role!==original.role || !acceptingMessageIds.includes(message.id) && protectedFields.some(key=>Object.hasOwn(message,key) && canonical(message[key])!==canonical(original[key] ?? null))) fail('draft-marker-write-requires-lifecycle');
            if(Object.hasOwn(message,'displayContent') && message.displayContent!==message.content) fail('display-write-requires-lifecycle');
            if(message.content!==original.content) {
                const working=this.db.prepare("SELECT draft_id,attempt_id FROM working_message_links WHERE campaign=? AND legacy_id=? AND role='assistant'").get(this.campaign,message.id);
                if(!working) fail('canonical-history-edit-requires-command');
                const loaded=new DraftRepository(this.db,this.campaign).load(working.draft_id),attempt=loaded.set.attempts.find(row=>row.id===working.attempt_id);
                if(attempt?.status!=='streaming') fail('visible-edit-requires-lifecycle');
                operations.push({ kind:'draft.visible',setId:loaded.set.id,attemptId:attempt.id,text:message.content,expectedVersion:loaded.version });
            }
            return { compatibilityRef:message.id,...strip(message,[...MESSAGE_CORE_FIELDS,'swipeSet','swipeActiveIndex','debugPayload','precontext','retryable']) };
        });
        const retained=remainders.state.messages.slice(0,messageOrdinalOffset),combined=[...retained,...messages];
        if(new Set(combined.map(row=>row.compatibilityRef ?? row.id)).size!==combined.length) fail('duplicate-checked-message');
        after.state={ ...remainders.state,...strip(incoming,['context','messages','onStageNpcIds','inventoryItems']),context:residualContext,messages:combined };
        if(context.playerCharacter) delete after.state.playerCreationTemplate;
        if(inventoryProjection || generatedInventory) after['host.compatibility']={ ...after['host.compatibility'],inventory:'legacy-lines-v1' };
        assertLegacyRemainder('state',after.state);
        return { after,operations };
    }
}
