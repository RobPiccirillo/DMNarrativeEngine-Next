import { liveTransaction } from '../../db/liveCampaignDb.js';
import { createHostRecordFields } from './HostRecordFields.js';
import { CampaignRepository } from './CampaignRepository.js';
import { AuthorityRepository } from './AuthorityRepository.js';
import { createMutationService } from './MutationRepository.js';
import { assertSafeCanonicalInput } from '../../services/canonicalAdoption/source.js';
import { assertLegacyRemainder } from '../../services/canonicalAuthority/remainderFields.js';
import { fail } from './value.js';
import { legacyOperationOutcome,hostOperationOutcome } from './LegacyOperationOutcomeRepository.js';

export class HostCollectionRepository {
    constructor(db,campaign,{ guardWrite=()=>{} }={}) { this.db=db; this.campaign=campaign; this.guardWrite=guardWrite; }
    historical(request) {
        const legacy=legacyOperationOutcome(this.db,this.campaign,{ key:'legacy-collection-save:'+request.requestId,format:'legacy-collection-save-v1',request }); if(legacy) return legacy;
        return hostOperationOutcome(this.db,this.campaign,{ key:'collection-save:'+request.requestId,writer:'host.checked-collection-save',request });
    }
    save(request,inputs) { return liveTransaction(this.db,()=>this.saveInTransaction(request,inputs)); }
    saveInTransaction(request,{ previous,remainders,storage,expectedVersion,makeLegacyStep,assertResidualCurrent }) {
        if(!request || Object.keys(request).some(key=>!['requestId','family','value'].includes(key)) || typeof request.requestId!=='string' || !/^[a-f0-9-]{36}$/.test(request.requestId) || typeof request.family!=='string' || !Object.hasOwn(request,'value')) fail('invalid-checked-collection-save');
        assertSafeCanonicalInput(request);
        const historical=this.historical(request); if(historical) return historical;
        this.guardWrite();
        const records=createHostRecordFields(this.db,this.campaign,{ onStageIds:previous.state?.onStageNpcIds }),after=structuredClone(remainders),kind={ npcs:'npc',locations:'place','mod-enemies-instances':'enemy' }[request.family];
        after[request.family]=kind?records.entityRows(kind,previous[request.family] ?? [],request.value):structuredClone(request.value);
        assertLegacyRemainder(request.family,after[request.family]);
        const allocator=new CampaignRepository(this.db),authority=new AuthorityRepository(this.db,this.campaign).view('identity-control'),command={ campaignId:this.campaign,commandId:liveTransaction(this.db,()=>allocator.allocate('command',this.campaign)),domainId:'identity-control',kind:'state.save',provenance:{ origin:'deterministic-engine',writerId:'host.checked-collection-save' },expectedOwner:authority.owner,expectedFormatEpoch:authority.formatEpoch,expectedVersion:{ mode:'exact',version:expectedVersion },idempotency:{ mode:'caller-key',key:'collection-save:'+request.requestId },payload:{ operations:records.operations,legacySteps:[makeLegacyStep(after)],hostRequest:request } };
        const trusted=new WeakSet([command]);
        return createMutationService({ db:this.db,authorize:actual=>trusted.has(actual),guardWrite:()=>{ this.guardWrite(); assertResidualCurrent(); } }).apply(command,storage);
    }
}
