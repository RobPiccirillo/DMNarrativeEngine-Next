import { canonical,digest,hash,fail } from './value.js';

/** Replay envelopes retain public command identity and bundle evidence only.
 * Outcomes remain in command_outcomes; envelopes cannot restore Story or make
 * a command executable in a displaced fictional snapshot. */
export function legacyReplayBundle(db,campaign,outcome) {
    if(outcome.semantic_format!=='legacy-story-accept-v1' || hash(outcome.semantic)!==outcome.semantic_digest) fail('legacy-replay-outcome-conflict');
    const receipt=db.prepare('SELECT receipt FROM legacy_history_receipts WHERE campaign=? AND operation_key=?').get(campaign,outcome.logical_key);
    const command=db.prepare('SELECT record FROM adopted_legacy_commands WHERE campaign=? AND operation_key=?').get(campaign,outcome.logical_key);
    const retained=db.prepare('SELECT * FROM legacy_replay_envelopes WHERE campaign=? AND operation_key=?').get(campaign,outcome.logical_key);
    const versions=[];
    if(receipt) {
        const record=JSON.parse(receipt.receipt);
        if(record.logicalKey!==outcome.logical_key || record.semanticRequest!==outcome.semantic || record.semanticDigest!==outcome.semantic_digest) fail('legacy-replay-receipt-conflict');
        versions.push(record.bundleDigest);
    }
    if(command) {
        const record=JSON.parse(command.record);
        if(record.status!=='completed' || record.semanticRequest!==outcome.semantic || record.semanticDigest!==outcome.semantic_digest || record.commandId!==outcome.command_id) fail('legacy-replay-command-conflict');
        versions.push(record.frozen.bundleDigest);
    }
    if(retained) {
        const envelope=JSON.parse(retained.envelope);
        if(canonical(envelope)!==retained.envelope || digest(envelope)!==retained.digest || envelope.format!=='legacy-acceptance-replay-v1' || envelope.semanticDigest!==outcome.semantic_digest || envelope.commandId!==outcome.command_id || envelope.logicalKey!==outcome.logical_key) fail('legacy-replay-envelope-conflict');
        versions.push(envelope.bundleDigest);
    }
    if(!versions.length || versions.some(value=>value!==null && !/^sha256:[a-f0-9]{64}$/.test(value ?? '')) || versions.some(value=>value!==versions[0])) fail('legacy-replay-bundle-evidence-conflict');
    return versions[0];
}

export function preserveLegacyReplayEnvelopes({ restored,displaced,campaign }) {
    if(!restored.inTransaction) fail('legacy-replay-retention-transaction-required');
    for(const row of displaced.prepare("SELECT * FROM command_outcomes WHERE campaign=? AND semantic_format='legacy-story-accept-v1'").all(campaign)) {
        const bundleDigest=legacyReplayBundle(displaced,campaign,row),envelope={ format:'legacy-acceptance-replay-v1',logicalKey:row.logical_key,commandId:row.command_id,semanticDigest:row.semantic_digest,bundleDigest },encoded=canonical(envelope);
        const existing=restored.prepare('SELECT envelope,digest FROM legacy_replay_envelopes WHERE campaign=? AND operation_key=?').get(campaign,row.logical_key);
        if(existing && (existing.envelope!==encoded || existing.digest!==digest(envelope))) fail('restore-legacy-replay-envelope-conflict');
        if(!existing) restored.prepare('INSERT INTO legacy_replay_envelopes VALUES (?,?,?,?,?,?,?)').run(campaign,'narrative-evidence',row.mode,row.logical_key,row.command_id,encoded,digest(envelope));
    }
}
