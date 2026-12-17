import { isNarratorRequest } from '@narrative/engine/contracts/narratorDirection';
import { liveTransaction } from '../../db/liveCampaignDb.js';
import { NarratorRepository } from './NarratorRepository.js';
import { CampaignRepository } from './CampaignRepository.js';
import { createMutationService } from './MutationRepository.js';
import { canonical,hash,fail } from './value.js';

export class HostNarratorRepository {
    constructor(db,campaign,{ guardWrite=()=>{},boundary=()=>{} }={}) { Object.assign(this,{ db,campaign,guardWrite,boundary,repository:new NarratorRepository(db,campaign) }); }
    historical(request) {
        if(!isNarratorRequest(request,this.campaign)) fail('invalid-narrator-request');
        const row=this.db.prepare("SELECT * FROM command_outcomes WHERE campaign=? AND domain='narrator-direction' AND mode='caller-key' AND logical_key=?").get(this.campaign,'narrator:'+request.requestId);
        if(!row) return null;
        if(hash(row.semantic)!==row.semantic_digest) fail('outcome-integrity-conflict');
        if(canonical(JSON.parse(row.semantic).command.payload.request)!==canonical(request)) fail('idempotency-key-reused');
        return { status:'duplicate',value:JSON.parse(row.result),version:row.content_version,disposition:row.disposition };
    }
    execute(request,storage) {
        const historical=this.historical(request); if(historical) return historical;
        this.guardWrite();
        const prepared=this.repository.prepare(request);
        return liveTransaction(this.db,()=>{
            const historical=this.historical(request); if(historical) return historical;
            const view=this.repository.view(),allocator=new CampaignRepository(this.db);
            const command={ campaignId:this.campaign,commandId:allocator.allocate('command',this.campaign),domainId:'narrator-direction',kind:'narrator.command',provenance:{ origin:'current-user-action',writerId:'host.narrator-editor' },expectedOwner:view.owner,expectedFormatEpoch:view.formatEpoch,expectedVersion:{ mode:'exact',version:this.repository.version() },idempotency:{ mode:'caller-key',key:'narrator:'+request.requestId },payload:{ request,prepared } };
            const trusted=new WeakSet([command]);
            return createMutationService({ db:this.db,authorize:actual=>trusted.has(actual),guardWrite:this.guardWrite,boundary:this.boundary }).apply(command,storage);
        });
    }
}
