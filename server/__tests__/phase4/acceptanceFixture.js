import { liveTransaction } from '../../db/liveCampaignDb.js';
import { CampaignRepository } from '../../repositories/live/CampaignRepository.js';
import { AcceptanceRepository } from '../../repositories/live/AcceptanceRepository.js';
import { canonicalAcceptanceCandidate } from '@narrative/engine/contracts/canonicalDraftLifecycle';
import { storyHash } from '../../repositories/live/value.js';
import { createMutationService } from '../../services/canonicalAuthority/mutationService.js';

export function seedAcceptedCandidate(db,campaign,binding) {
    const allocator=new CampaignRepository(db);
    const set=liveTransaction(db,()=>{
        const id=allocator.allocate('draft',campaign),attemptId=allocator.allocate('generation-attempt',campaign),revisionId=allocator.allocate('revision',campaign),position=JSON.stringify([null,null,null,null,0]);
        const value={ campaignId:campaign,id,turnReference:allocator.allocate('turn',campaign),sourceMessageId:'source',assistantMessageId:'assistant',archivedUserText:'Wait.',expectedHead:'head-v1:0',state:'ready',selectionVersion:'selection-1',attempts:[{ id:attemptId,setId:id,kind:'initial',status:'completed',profileId:'constrained-local-v1',callReference:allocator.allocate('model-call',campaign),generationPosition:position }],revisions:[{ id:revisionId,setId:id,attemptId,reason:'initial',provenance:'host-generation',text:'  Exact 雪 prose.\n',hash:storyHash('  Exact 雪 prose.\n'),generationPosition:position }],revisionOrder:[revisionId],selectedRevisionId:revisionId,displayedRevisionId:revisionId };
        return value;
    });
    const service=createMutationService({ db,authorize:()=>true });
    const lifecycleCommand=(kind,payload,key)=>({ campaignId:campaign,commandId:createCommandId(db,allocator,campaign),domainId:'draft-messages',kind,provenance:{ origin:'current-user-action',writerId:'host.lifecycle' },expectedOwner:'sqlite.lifecycle',expectedFormatEpoch:2,expectedVersion:kind==='draft.begin'?{ mode:'create-if-absent' }:{ mode:'exact',version:payload.expectedLifecycleVersion },idempotency:{ mode:'caller-key',key },payload });
    const streaming={ ...set,state:'streaming',selectionVersion:'streaming',attempts:set.attempts.map(attempt=>({ ...attempt,status:'streaming' })),revisions:[],revisionOrder:[] };
    delete streaming.selectedRevisionId; delete streaming.displayedRevisionId;
    service.apply(lifecycleCommand('draft.begin',{ set:streaming },'begin'),binding);
    service.apply(lifecycleCommand('draft.finish',{ set,expectedLifecycleVersion:`draft-v1:${set.id}:1` },'finish'),binding);
    const candidate=canonicalAcceptanceCandidate(set,set.revisions[0].text);
    const command=liveTransaction(db,()=>({ campaignId:campaign,commandId:allocator.allocate('command',campaign),domainId:'narrative-evidence',kind:'story.accept',provenance:{ origin:'current-user-action',writerId:'host.acceptance' },expectedOwner:'sqlite.canonical',expectedFormatEpoch:2,expectedVersion:{ mode:'exact',version:'head-v1:0' },idempotency:{ mode:'caller-key',key:'accept-once' },payload:{ preparationKey:'accept-once',candidate,changes:[] } }));
    new AcceptanceRepository(db,campaign).prepare(command,{ storage:{ incarnation:binding.incarnation,generation:binding.generation,nonce:binding.nonce },legacySteps:[] });
    return command;
}
const createCommandId=(db,allocator,campaign)=>liveTransaction(db,()=>allocator.allocate('command',campaign));
