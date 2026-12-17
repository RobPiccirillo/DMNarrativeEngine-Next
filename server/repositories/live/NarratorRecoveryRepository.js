import { runLiveCommand } from '../../db/liveCampaignDb.js';
import { CampaignRepository } from './CampaignRepository.js';
import { OutcomeRepository } from './OutcomeRepository.js';
import { canonical,digest,fail } from './value.js';

const restores=new WeakSet();
export const isNarratorRestoreCommand=command=>restores.has(command);
export function restoreNarratorMetadata({ restored,displaced,campaign,generation,parentBackupDigest,imported=false }) {
    if(!restored.inTransaction || !generation || !parentBackupDigest) fail('narrator-restore-transaction-required');
    const previous=displaced.prepare('SELECT * FROM narrator_authority WHERE campaign=?').get(campaign),target=restored.prepare('SELECT * FROM narrator_authority WHERE campaign=?').get(campaign);
    if(!previous && !target) return;
    if(target?.first_write && previous?.first_write && target.first_command!==previous.first_command) fail('restore-narrator-latch-conflict');
    const allocator=new CampaignRepository(restored),command={ campaignId:campaign,commandId:allocator.allocate('command',campaign),domainId:'narrator-direction',kind:'narrator.restore',expectedOwner:'sqlite.narrator',expectedFormatEpoch:Math.max(target?.epoch ?? 1,previous?.epoch ?? 1)+1,expectedVersion:{ mode:'exact',version:'narrator-restore:'+generation },provenance:{ origin:'recovery-repair',writerId:'host.snapshot-restore' },idempotency:{ mode:'caller-key',key:'narrator-restore:'+generation },payload:{ generation,parentBackupDigest,imported } };
    restores.add(command);
    return runLiveCommand(restored,command,()=>{
        const outcomes=new OutcomeRepository(restored,campaign),historical=outcomes.find(command); if(historical) return historical;
        const evidence=allocator.allocate('evidence',campaign);
        restored.prepare('INSERT INTO provenance VALUES (?,?,?,?,?,?)').run(campaign,evidence,null,'recovery-repair','host.narrator-restore',canonical({ generation,parentBackupDigest,targetControl:target ?? null,displacedControl:previous ?? null }));
        const insert=(table,row)=>{
            const columns=Object.keys(row); restored.prepare(`INSERT INTO ${table} (${columns.join(',')}) VALUES (${columns.map(()=>'?').join(',')})`).run(...columns.map(key=>row[key]));
        };
        if(!target) insert('narrator_authority',{ ...previous,epoch:command.expectedFormatEpoch,control_revision:previous.control_revision+1,verification:evidence });
        else restored.prepare('UPDATE narrator_authority SET epoch=?,control_revision=?,verification=? WHERE campaign=?').run(command.expectedFormatEpoch,Math.max(target.control_revision,previous?.control_revision ?? 0)+1,evidence,campaign);
        let scope=restored.prepare('SELECT * FROM narrator_scope_state WHERE campaign=?').get(campaign);
        const previousScope=displaced.prepare('SELECT * FROM narrator_scope_state WHERE campaign=?').get(campaign);
        if(!scope) {
            scope={ ...previousScope,scene:allocator.allocate('narrator-scene',campaign),session:allocator.allocate('narrator-session',campaign),provenance:evidence };
            insert('narrator_scope_state',scope);
        }
        if(imported) restored.prepare('UPDATE narrator_profiles SET approved=0 WHERE campaign=?').run(campaign);
        const before=restored.prepare("SELECT * FROM narrator_directions WHERE campaign=? AND status='active'").all(campaign);
        restored.prepare("UPDATE narrator_directions SET status='expired',terminal_reason='restore-boundary',version=version+1 WHERE campaign=? AND status='active'").run(campaign);
        const displacedRows=displaced.prepare('SELECT * FROM narrator_directions WHERE campaign=? ORDER BY ordinal').all(campaign);
        let ordinal=Math.max(scope.next_ordinal,previousScope?.next_ordinal ?? 1);
        for(const row of displacedRows) {
            const existing=restored.prepare('SELECT id FROM narrator_directions WHERE campaign=? AND id=?').get(campaign,row.id);
            if(existing) continue;
            const terminal=['consumed','expired','removed'].includes(row.status);
            const draftExists=row.consumed_draft && restored.prepare('SELECT 1 FROM draft_sets WHERE campaign=? AND id=?').get(campaign,row.consumed_draft);
            const retained={ ...row,ordinal:ordinal++,...(!terminal || row.status==='consumed' && !draftExists?{ status:row.kind==='continuity-request'?'removed':'expired',terminal_reason:'restore-boundary',consumed_draft:null,version:row.version+1 }:{}) };
            insert('narrator_directions',retained);
        }
        for(const row of displaced.prepare('SELECT * FROM narrator_turn_bindings WHERE campaign=?').all(campaign)) {
            const existing=restored.prepare('SELECT * FROM narrator_turn_bindings WHERE campaign=? AND draft=?').get(campaign,row.draft);
            if(existing && canonical(existing)!==canonical(row)) fail('restore-narrator-binding-conflict');
            if(!existing && restored.prepare('SELECT 1 FROM draft_sets WHERE campaign=? AND id=?').get(campaign,row.draft)) insert('narrator_turn_bindings',row);
            else if(!existing) {
                const id=allocator.allocate('evidence',campaign);
                restored.prepare('INSERT INTO provenance VALUES (?,?,?,?,?,?)').run(campaign,id,null,'recovery-repair','host.restore-displaced-narrator-binding',canonical({ record:row }));
            }
        }
        restored.prepare('UPDATE narrator_scope_state SET version=?,content_revision=?,next_ordinal=?,provenance=? WHERE campaign=?').run(Math.max(scope.version,previousScope?.version ?? 0)+1,Math.max(scope.content_revision,previousScope?.content_revision ?? 0)+1,ordinal,evidence,campaign);
        const value={ generation,expired:before.map(row=>row.id),displacedDigest:digest(displacedRows),profilePolicy:'selected-snapshot',evidence };
        outcomes.record(command,value,'narrator-restore:'+generation);
        return value;
    });
}
