import { validateLifecycleSources } from '../lifecycleValidation.js';
import { parseStrictJson } from '../../lib/durablePublication.js';
import { assertSafeCanonicalInput,assertTypedLegacyDraftSet } from './source.js';
import { canonical,fail,hash,storyHash } from '../../repositories/live/value.js';
import { validateDraftSet } from '@narrative/engine/contracts/draftLifecycle';
import { parseCompatibilityReference } from '@narrative/engine/contracts/identity';

/** Validate again at the durable observation sink, rather than trusting a
 * caller-supplied hash to establish lifecycle identity or source currentness. */
export function assertShadowLifecycleWitness(operation,inventory) {
    const witness=operation.witness;
    if(!witness) {
        if(operation.witnessDigest!==undefined && operation.witnessDigest!==null) fail('invalid-shadow-lifecycle-witness');
        return;
    }
    const reject=()=>fail('invalid-shadow-lifecycle-witness');
    if(operation.kind!=='acceptance' || hash(JSON.stringify(witness))!==operation.witnessDigest) reject();
    assertSafeCanonicalInput(witness); assertTypedLegacyDraftSet(witness.set); validateDraftSet(witness.set);
    if(witness.format!=='shadow-lifecycle-witness-v1' || Object.keys(witness).some(key=>!['format','campaignInstance','storageToken','draftSource','stateSource','set','messages','transitions'].includes(key)) || typeof witness.storageToken!=='string' || !witness.storageToken) reject();
    for(const [key,suffix] of [['draftSource','.drafts.json'],['stateSource','.state.json']]) {
        const source=witness[key];
        if(!source || Object.keys(source).some(field=>!['path','version'].includes(field)) || typeof source.path!=='string' || !source.path.endsWith(suffix) || !inventory.some(row=>row.path===source.path && row.presence==='present' && row.hash===source.version)) reject();
    }
    if(witness.draftSource.path.slice(0,-'.drafts.json'.length)!==witness.stateSource.path.slice(0,-'.state.json'.length)) reject();
    const { set,messages }=witness,candidate=operation.record.frozen.candidate;
    for(const attempt of set.attempts) {
        const reference=parseCompatibilityReference(attempt.callReference,'model-call');
        if(!reference || JSON.parse(decodeURIComponent(reference.slice('sid:1:r:'.length)))[1]!==witness.campaignInstance) reject();
    }
    if(!Array.isArray(witness.transitions)) reject();
    const transitionIds=new Set();
    for(const transition of witness.transitions) {
        if(!transition || Object.keys(transition).some(key=>!['id','request','result'].includes(key)) || typeof transition.id!=='string' || !/^[a-f0-9-]{36}$/.test(transition.id) || transitionIds.has(transition.id) || typeof transition.request!=='string') reject();
        transitionIds.add(transition.id);
        let request; try { request=JSON.parse(transition.request); } catch { reject(); }
        assertSafeCanonicalInput(request);
        if(request.transitionId!==transition.id || canonical(request)!==transition.request || !['begin','finish','edit','select','restore','discard'].includes(request.action) || !transition.result || Object.keys(transition.result).some(key=>!['attempt','revision'].includes(key)) || request.setId!==set.id && transition.result.attempt?.setId!==set.id && transition.result.revision?.setId!==set.id) reject();
        for(const key of ['attempt','revision']) if(transition.result[key] && canonical(transition.result[key])!==canonical((key==='attempt'?set.attempts:set.revisions).find(row=>row.id===transition.result[key].id) ?? null)) {
            // Begin results legitimately retain the streaming status before finish.
            const value=transition.result[key],known=(key==='attempt'?set.attempts:set.revisions).find(row=>row.id===value.id);
            if(key!=='attempt' || !known || value.status!=='streaming' || canonical({ ...value,status:known.status })!==canonical(known)) reject();
        }
    }
    if(set.campaignInstance!==witness.campaignInstance || candidate.campaignInstance!==witness.campaignInstance || !['accepted','acknowledged'].includes(set.state)) reject();
    for(const [field,expected] of Object.entries({ id:candidate.setId,turnReference:candidate.turnReference,sourceMessageId:candidate.sourceMessageId,assistantMessageId:candidate.assistantMessageId,archivedUserText:candidate.archivedUserText,expectedHead:candidate.expectedHead,selectedRevisionId:candidate.revisionId,displayedRevisionId:candidate.revisionId })) if(set[field]!==expected) reject();
    const revision=set.revisions.find(row=>row.id===candidate.revisionId);
    if(set.revisions.some(row=>storyHash(row.text)!==row.hash)) reject();
    if(!revision || revision.hash!==candidate.hash || storyHash(revision.text)!==candidate.hash || !Array.isArray(messages) || messages.length!==2) reject();
    for(const [index,id] of [set.sourceMessageId,set.assistantMessageId].entries()) {
        const row=messages[index];
        if(!row || Object.keys(row).some(key=>!['ordinal','value'].includes(key)) || !Number.isSafeInteger(row.ordinal) || row.ordinal<0 || row.value?.id!==id || row.value.role!==['user','assistant'][index] || ['debugPayload','precontext','retryable'].some(key=>Object.hasOwn(row.value,key))) reject();
    }
    if(messages[0].ordinal===messages[1].ordinal || set.sourceMessageId===set.assistantMessageId) reject();
    // Completed acceptance may have subsequently maintained visible wording.
    // Its closed original revision is always retained verbatim in the set.
    if(canonical(set.revisionOrder)!==canonical(set.revisions.map(row=>row.id)) || new Set(set.revisionOrder).size!==set.revisions.length) reject();
}

/** Retain typed, player-visible lifecycle facts from the same observed source
 * frame. An unresolved or unsupported frame requires typed reimport instead. */
export function attachShadowLifecycleWitnesses(captured,campaign,operations,lifecycleOptions={}) {
    if(!operations.some(row=>row.kind==='acceptance')) return operations;
    const source=family=>captured.sources.find(row=>row.family===family && row.presence==='present'),draftSource=source('drafts'),stateSource=source('state');
    if(!draftSource || !stateSource) return operations;
    const read=suffix=>captured.sourceBytes.get(`campaigns/${campaign}${suffix}`) ?? null;
    if(!validateLifecycleSources(read,lifecycleOptions).valid) return operations;
    const drafts=parseStrictJson(captured.sourceBytes.get(draftSource.path)),state=parseStrictJson(captured.sourceBytes.get(stateSource.path));
    if(!drafts.storageGuard?.token || drafts.storageGuard.phase!=='ready') return operations;
    const sets=new Map(drafts.sets.map(set=>[set.id,set])),messages=new Map(state.messages.map((value,ordinal)=>[value.id,{ ordinal,value }]));
    return operations.map(operation=>{
        if(operation.kind!=='acceptance') return operation;
        const candidate=operation.record.frozen.candidate,set=sets.get(candidate.setId);
        if(!set || !['accepted','acknowledged'].includes(set.state)) return operation;
        const pair=[messages.get(set.sourceMessageId),messages.get(set.assistantMessageId)];
        if(pair.some(row=>!row) || pair[0].value.role!=='user' || pair[1].value.role!=='assistant') return operation;
        if(pair.some(row=>['debugPayload','precontext','retryable'].some(key=>Object.hasOwn(row.value,key)))) return operation;
        assertTypedLegacyDraftSet(set); pair.forEach(row=>assertSafeCanonicalInput(row.value));
        const transitions=(drafts.transitions ?? []).filter(row=>{ const request=JSON.parse(row.request); return request.setId===set.id || row.result.attempt?.setId===set.id || row.result.revision?.setId===set.id; });
        const witness={ format:'shadow-lifecycle-witness-v1',campaignInstance:drafts.campaignInstance,storageToken:drafts.storageGuard.token,draftSource:{ path:draftSource.path,version:draftSource.hash },stateSource:{ path:stateSource.path,version:stateSource.hash },set,messages:pair,transitions };
        const bytes=JSON.stringify(witness);
        const retained={ ...operation,witness:JSON.parse(bytes),witnessDigest:hash(bytes) };
        assertShadowLifecycleWitness(retained,captured.sources); return retained;
    });
}
