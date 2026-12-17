import { isNarratorRequest } from '@narrative/engine/contracts/narratorDirection';
import { canonical,hash } from './value.js';

export function auditNarratorHistory({ db,campaign,row,semantic,result,provenance,changeSets }) {
    const command=semantic.command;
    if(row.semantic_format!=='mutation-command-v1' || semantic.schema!=='mutation-command-v1' || command?.campaignId!==campaign || command.domainId!=='narrator-direction' || row.applied_owner!=='sqlite.narrator' || row.mode!=='caller-key' || row.applied_epoch<2 || command.idempotency?.mode!=='caller-key' || command.idempotency.key!==row.logical_key) throw new Error('narrator-receipt-binding');
    if(command.kind==='narrator.command') {
        const request=command.payload?.request;
        if(command.provenance?.origin!=='current-user-action' || command.provenance.writerId!=='host.narrator-editor' || !isNarratorRequest(request,campaign) || row.logical_key!=='narrator:'+request.requestId) throw new Error('narrator-host-request-binding');
        const sets=db.prepare('SELECT * FROM change_sets WHERE campaign=? AND command_id=?').all(campaign,row.command_id);
        if(sets.length!==1 || sets[0].id!==result.changeSet || sets[0].commit_sequence!==null) throw new Error('narrator-change-set');
        const records=db.prepare('SELECT * FROM change_set_records WHERE campaign=? AND change_set=?').all(campaign,sets[0].id);
        if(records.length!==1 || records[0].domain!=='narrator-direction') throw new Error('narrator-core-write');
        const evidence=db.prepare('SELECT * FROM provenance WHERE campaign=? AND id=?').get(campaign,sets[0].provenance);
        if(evidence?.origin!=='current-user-action' || evidence.writer!=='host.narrator-editor' || evidence.commit_sequence!==null || evidence.semantic!==canonical(command.provenance)) throw new Error('narrator-provenance');
        provenance.add(evidence.id); changeSets.add(sets[0].id);
    } else if(command.kind==='narrator.restore') {
        const evidence=db.prepare('SELECT * FROM provenance WHERE campaign=? AND id=?').get(campaign,result.evidence);
        if(command.provenance?.writerId!=='host.snapshot-restore' || evidence?.writer!=='host.narrator-restore' || evidence.commit_sequence!==null || JSON.parse(evidence.semantic).generation!==command.payload.generation || row.logical_key!=='narrator-restore:'+command.payload.generation) throw new Error('narrator-restore-provenance');
        provenance.add(evidence.id);
    } else throw new Error('narrator-command-kind');
    const control=db.prepare('SELECT * FROM narrator_authority WHERE campaign=?').get(campaign);
    const activation=db.prepare("SELECT * FROM provenance WHERE campaign=? AND writer='host.narrator-activation'").all(campaign);
    if(!control?.first_write || control.stage!=='retired' || activation.length!==1 || activation[0].commit_sequence!==null || activation[0].origin!=='migration' || JSON.parse(activation[0].semantic).command!==control.first_command) throw new Error('narrator-activation-binding');
    provenance.add(activation[0].id);
    for(const evidence of db.prepare("SELECT * FROM provenance WHERE campaign=? AND writer='host.restore-displaced-narrator-binding'").all(campaign)) {
        const record=JSON.parse(evidence.semantic).record;
        if(evidence.origin!=='recovery-repair' || evidence.commit_sequence!==null || record?.campaign!==campaign || hash(record.snapshot)!==record.snapshot_hash) throw new Error('narrator-displaced-binding');
        provenance.add(evidence.id);
    }
}
