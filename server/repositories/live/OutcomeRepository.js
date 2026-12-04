import { canonical, hash, fail } from './value.js';
import { isLegacyAcceptanceCommand } from '@narrative/engine/contracts/legacyAcceptance';

export function commandSemantics(command) {
    const { expectedOwner: _owner,expectedFormatEpoch: _epoch,...semantic }=command;
    if (command.idempotency.mode==='caller-key') delete semantic.commandId;
    return canonical({ schema:'mutation-command-v1',command:semantic });
}
export class OutcomeRepository {
    constructor(db,campaign) { this.db=db; this.campaign=campaign; }
    key(command) { return command.idempotency.mode==='caller-key'?command.idempotency.key:command.commandId; }
    find(command) {
        const row=this.db.prepare('SELECT * FROM command_outcomes WHERE campaign=? AND domain=? AND mode=? AND logical_key=?').get(this.campaign,command.domainId,command.idempotency.mode,this.key(command));
        if (!row) {
            const fence=this.db.prepare('SELECT * FROM command_fences WHERE campaign=? AND domain=? AND mode=? AND logical_key=?').get(this.campaign,command.domainId,command.idempotency.mode,this.key(command));
            if (!fence) return null;
            if (fence.semantic_format!=='mutation-command-v1' || fence.semantic!==commandSemantics(command)) fail('idempotency-key-reused');
            fail('historical-command-displaced');
        }
        if (hash(row.semantic)!==row.semantic_digest) fail('outcome-integrity-conflict');
        if (row.semantic_format!=='mutation-command-v1' || row.semantic!==commandSemantics(command)) fail('idempotency-key-reused');
        return { status:'duplicate',value:JSON.parse(row.result),version:row.content_version,disposition:row.disposition };
    }
    record(command,value,version) {
        if (!this.db.inTransaction) fail('outcome-requires-transaction');
        const semantic=commandSemantics(command);
        this.db.prepare('INSERT INTO command_outcomes VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)').run(this.campaign,command.domainId,command.idempotency.mode,this.key(command),command.commandId,'mutation-command-v1',semantic,hash(semantic),canonical(value),version,command.expectedOwner,command.expectedFormatEpoch,'current');
    }
    findLegacy(logicalKey,command) {
        if (!isLegacyAcceptanceCommand(command)) fail('malformed-legacy-command');
        const row=this.db.prepare('SELECT o.* FROM command_aliases a JOIN command_outcomes o ON o.campaign=a.campaign AND o.domain=a.domain AND o.mode=a.mode AND o.logical_key=a.logical_key WHERE a.campaign=? AND a.alias=?').get(this.campaign,logicalKey);
        if (!row) return null;
        if (hash(row.semantic)!==row.semantic_digest) fail('outcome-integrity-conflict');
        const { expectedOwner:_owner,expectedFormatEpoch:_epoch,...semanticCommand }=command;
        if (row.semantic_format!=='legacy-story-accept-v1' || row.semantic!==canonical({ schema:'legacy-story-accept-v1',command:semanticCommand })) fail('idempotency-key-reused');
        return { status:'duplicate',value:JSON.parse(row.result),version:row.content_version,disposition:row.disposition };
    }
}
