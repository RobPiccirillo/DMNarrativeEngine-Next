import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { openLiveCampaignDb,liveTransaction } from '../../db/liveCampaignDb.js';
import { CampaignRepository } from '../../repositories/live/CampaignRepository.js';
import { AuthorityRepository } from '../../repositories/live/AuthorityRepository.js';
import { HostNarratorRepository } from '../../repositories/live/HostNarratorRepository.js';
import { NarratorRepository } from '../../repositories/live/NarratorRepository.js';
import { createMutationService } from '../../repositories/live/MutationRepository.js';
import { CanonicalRepository } from '../../repositories/live/CanonicalRepository.js';

export function bindingFixture(root,existing) {
    const file=existing?.dbFile ?? path.join(root,'campaign.sqlite'),db=openLiveCampaignDb({ file,mode:existing?'open-live':'create-candidate',...(existing?{ binding:existing.binding }:{}) }),allocator=new CampaignRepository(db);
    const campaign=existing?.binding.campaignId ?? allocator.initialize({ adoptionDigest:'binding-test',incarnation:'binding-test',generation:'binding-test',nonce:'binding-test' }),core=new AuthorityRepository(db,campaign);
    if(!existing) liveTransaction(db,()=>{ core.transition('verify',{ sourceDigest:'test',proofDigest:'test' }); core.transition('prepare-cutover'); core.transition('commit-cutover',{ nextEpoch:2 }); core.openReadiness({ status:'verified',artifactDigest:'test',controlGeneration:3,head:null }); });
    const narrator=new NarratorRepository(db,campaign),storage=allocator.binding();
    const operation=op=>new HostNarratorRepository(db,campaign).execute({ requestId:randomUUID(),expectedContentVersion:narrator.active().contentVersion,expectedScopeVersion:narrator.active().scopeVersion,operation:op },storage);
    function begin() {
        const expected=narrator.prepareBinding();
        return liveTransaction(db,()=>{
            const id=allocator.allocate('draft',campaign),attempt=allocator.allocate('generation-attempt',campaign);
            return { campaignId:campaign,commandId:allocator.allocate('command',campaign),domainId:'draft-messages',kind:'draft.begin',expectedOwner:'sqlite.lifecycle',expectedFormatEpoch:2,expectedVersion:{ mode:'create-if-absent' },provenance:{ origin:'current-user-action',writerId:'host.lifecycle' },idempotency:{ mode:'caller-key',key:randomUUID() },payload:{ narratorExpected:expected,set:{ campaignId:campaign,id,turnReference:allocator.allocate('turn',campaign),sourceMessageId:'user-'+id,assistantMessageId:'assistant-'+id,archivedUserText:'I wait by the door.',expectedHead:new CanonicalRepository(db,campaign,allocator).head().token,state:'streaming',selectionVersion:'initial',attempts:[{ id:attempt,setId:id,kind:'initial',status:'streaming',profileId:'constrained-local-v1',callReference:allocator.allocate('model-call',campaign) }],revisions:[],revisionOrder:[] } } };
        });
    }
    return { file,db,campaign,storage,narrator,operation,begin,apply:(command,boundary=()=>{})=>createMutationService({ db,authorize:()=>true,boundary }).apply(command,storage) };
}
