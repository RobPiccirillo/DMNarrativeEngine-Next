import { canonical,hash,fail } from './value.js';

/** Retained file-owner operation identity also applies after a later SQL cutover. */
export function legacyOperationOutcome(db,campaign,{ key,format,request }) {
    const row=db.prepare("SELECT semantic,semantic_digest,result FROM command_outcomes WHERE campaign=? AND domain='identity-control' AND mode='caller-key' AND logical_key=? AND semantic_format=?").get(campaign,key,format);
    const fence=!row?db.prepare("SELECT semantic FROM command_fences WHERE campaign=? AND domain='identity-control' AND mode='caller-key' AND logical_key=? AND semantic_format=?").get(campaign,key,format):null;
    if(!row && !fence) return null;
    if(row && hash(row.semantic)!==row.semantic_digest) fail('outcome-integrity-conflict');
    if((row ?? fence).semantic!==canonical(request)) fail('idempotency-key-reused');
    if(fence) fail('historical-command-displaced');
    return { status:'duplicate',value:JSON.parse(row.result) };
}

/** A SQL host save remains consumed when a pre-core-write rollback restores the
 * file owner. Resolve its original request before consulting currentness or files. */
export function hostOperationOutcome(db,campaign,{ key,writer,request }) {
    const row=db.prepare("SELECT semantic_format,semantic,semantic_digest,result FROM command_outcomes WHERE campaign=? AND domain='identity-control' AND mode='caller-key' AND logical_key=?").get(campaign,key);
    const fence=!row?db.prepare("SELECT semantic_format,semantic FROM command_fences WHERE campaign=? AND domain='identity-control' AND mode='caller-key' AND logical_key=?").get(campaign,key):null;
    if(!row && !fence) return null;
    if(row && hash(row.semantic)!==row.semantic_digest) fail('outcome-integrity-conflict');
    const stored=row ?? fence; let semantic;
    try { semantic=JSON.parse(stored.semantic); } catch { fail('outcome-integrity-conflict'); }
    const command=semantic.command;
    if(stored.semantic_format!=='mutation-command-v1' || semantic.schema!=='mutation-command-v1' || command?.campaignId!==campaign || command.domainId!=='identity-control' || command.kind!=='state.save' || command.provenance?.origin!=='deterministic-engine' || command.provenance.writerId!==writer || command.idempotency?.mode!=='caller-key' || command.idempotency.key!==key || !command.payload?.hostRequest || canonical(command.payload.hostRequest)!==canonical(request)) fail('idempotency-key-reused');
    if(fence) fail('historical-command-displaced');
    return { status:'duplicate',value:JSON.parse(row.result) };
}
