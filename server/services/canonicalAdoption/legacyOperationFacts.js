import { assertSafeCanonicalInput } from './source.js';
import { canonical,hash,fail } from '../../repositories/live/value.js';
import { parseStrictJson } from '../../lib/durablePublication.js';
import { verifyLegacyAcceptanceDocument } from '../legacyAcceptanceJournal.js';

export function assertSafeLegacyOperation(record) {
    assertSafeCanonicalInput(record);
    if(record.semanticRequest) assertSafeCanonicalInput(JSON.parse(record.semanticRequest));
    for(const step of [...(record.steps ?? []),...(record.frozen?.plans ?? []),...(record.operations ?? [])]) {
        if(typeof step.afterBase64==='string') {
            const bytes=Buffer.from(step.afterBase64,'base64');
            if(bytes.toString('base64')!==step.afterBase64 || !Buffer.from(bytes.toString('utf8'),'utf8').equals(bytes)) fail('invalid-legacy-encoded-effect');
            if(step.target!=='archive') {
                let value; try { value=parseStrictJson(bytes); } catch { fail('invalid-legacy-json-effect'); }
                assertSafeCanonicalInput(value);
            }
        }
        for(const patch of [...(step.patches ?? []),...(step.changes ?? [])]) {
            if(!Array.isArray(patch.path)) fail('invalid-legacy-json-effect');
            for(const key of patch.path) if(typeof key==='string') for(const snapshot of [patch.before,patch.after]) if(snapshot && Object.hasOwn(snapshot,'value')) assertSafeCanonicalInput({ [key]:snapshot.value });
        }
    }
}
/** Stable closed facts exclude acknowledgement/optional recall disposition, which may advance later. */
export function closedLegacyOperationDigest(record) {
    const { acknowledged:_ack,derivedRecall:_recall,...closed }=record;
    return hash(JSON.stringify(closed));
}
export function recordedLegacyOperations(journal,sourceVersion) {
    if(!journal) return [];
    if(!Array.isArray(journal.commands) || journal.maintenance!==undefined && !Array.isArray(journal.maintenance)) fail('invalid-shadow-source-journal');
    for(const record of [...journal.commands,...(journal.maintenance ?? [])]) assertSafeLegacyOperation(record);
    const pending=[...(journal.commands ?? []).filter(row=>row.status==='completed').map(record=>{
        if(typeof record.semanticRequest!=='string' || record.semanticDigest!==hash(record.semanticRequest)) fail('shadow-source-semantic-integrity-conflict');
        return { kind:'acceptance',key:record.logicalKey,beforeHead:record.frozen.candidate.expectedHead,afterHead:record.resultingHead,record };
    }),...(journal.maintenance ?? []).filter(row=>row.status==='completed').map(record=>({ kind:'maintenance',key:'legacy-maintenance:'+record.generation,beforeHead:record.beforeHead,afterHead:record.afterHead,record }))];
    verifyLegacyAcceptanceDocument(journal,journal.campaignInstance);
    const remaining=new Map(),ordered=[],keys=new Set(); let head=journal.head;
    if(typeof head!=='string' || !head) fail('shadow-source-operation-chain-conflict');
    for(const operation of pending) {
        if(typeof operation.beforeHead!=='string' || !operation.beforeHead || typeof operation.afterHead!=='string' || !operation.afterHead || remaining.has(operation.afterHead)) fail('shadow-source-operation-chain-conflict');
        remaining.set(operation.afterHead,operation);
    }
    while(remaining.size) {
        const operation=remaining.get(head);
        if(!operation) fail('shadow-source-operation-chain-conflict'); remaining.delete(head);
        if(keys.has(operation.key)) fail('shadow-source-operation-key-conflict'); keys.add(operation.key);
        ordered.push({ ...operation,sourceVersion,closedDigest:closedLegacyOperationDigest(operation.record) }); head=operation.beforeHead;
    }
    ordered.reverse();
    // JSON source records preserve insertion order for byte-significant P3 field patches.
    canonical(ordered); return ordered;
}
