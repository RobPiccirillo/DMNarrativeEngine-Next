import { describe,it,expect } from 'vitest';
import { createStableId,createCompatibilityReferences,ROOT_CAMPAIGN_SCOPE } from '../identity';
import type { CanonicalDraftSet } from '../canonicalDraftLifecycle';
import { addCanonicalAttempt,finishCanonicalAttempt,sealCanonicalRevision,canonicalAcceptanceCandidate,validateCanonicalDraftSet } from '../canonicalDraftLifecycle';
import { hashStoryVisible } from '../draftLifecycle';

const campaign=createStableId({ kind:'campaign',campaign:ROOT_CAMPAIGN_SCOPE,namespace:'test',key:'a' });
const id=<K extends string>(kind:K,key:string)=>createStableId({ kind,campaign,namespace:'test',key });
describe('canonical lifecycle uses the Phase 3 pure rules through explicit projection',()=>{
    it('preserves exact selection, source action, movement and hash without accepting compatibility identities',async()=>{
        let set:CanonicalDraftSet={ campaignId:campaign,id:id('draft','d'),turnReference:id('turn','t'),sourceMessageId:'u',assistantMessageId:'a',archivedUserText:'Wait.',expectedHead:'head-v1:0',selectionVersion:'v1',state:'draft',attempts:[],revisions:[],revisionOrder:[] };
        const position=JSON.stringify([null,null,null,null,0]);
        const attempt={ id:id('generation-attempt','a'),setId:set.id,kind:'initial' as const,status:'streaming' as const,profileId:'constrained-local-v1' as const,callReference:id('model-call','c'),generationPosition:position };
        set=addCanonicalAttempt(set,attempt,'v2'); set=finishCanonicalAttempt(set,attempt.id,'completed','v3');
        const text='  Snow 雪.\n',hash=await hashStoryVisible(text,async()=>new Uint8Array(32));
        set=sealCanonicalRevision(set,{ id:id('revision','r'),setId:set.id,attemptId:attempt.id,reason:'initial',provenance:'host-generation',text,hash,generationPosition:position },'v4');
        expect(set).toStrictEqual(JSON.parse(JSON.stringify(set)));
        expect(canonicalAcceptanceCandidate(set,text)).toMatchObject({ campaignId:campaign,setId:set.id,revisionId:id('revision','r'),hash,archivedUserText:'Wait.',generationPosition:position });
        const other=createStableId({ kind:'campaign',campaign:ROOT_CAMPAIGN_SCOPE,namespace:'test',key:'b' });
        expect(()=>validateCanonicalDraftSet({ ...set,campaignId:other })).toThrow('canonical-lifecycle-scope-conflict');
        const legacy=createCompatibilityReferences({ kind:'draft',campaign:'legacy',namespace:'test',family:'test',version:'1',scope:{ mode:'compatibility' } },['d'])[0];
        // @ts-expect-error Compatibility references must not become canonical lifecycle IDs.
        const invalid:CanonicalDraftSet={ ...set,id:legacy };
        expect(()=>validateCanonicalDraftSet(invalid)).toThrow('canonical-lifecycle-scope-conflict');
    });
});
