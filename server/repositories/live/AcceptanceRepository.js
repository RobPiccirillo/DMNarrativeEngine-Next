import { canonicalAcceptanceCandidate } from '@narrative/engine/contracts/canonicalDraftLifecycle';
import { liveTransaction } from '../../db/liveCampaignDb.js';
import { DraftRepository } from './DraftRepository.js';
import { CampaignRepository } from './CampaignRepository.js';
import { AuthorityRepository } from './AuthorityRepository.js';
import { OutcomeRepository,commandSemantics } from './OutcomeRepository.js';
import { canonical,fail } from './value.js';
import { assertLegacyRemainder } from '../../services/canonicalAuthority/remainderFields.js';

export class AcceptanceRepository {
    constructor(db,campaign) { this.db=db; this.campaign=campaign; }
    prepare(command,inputs) {
        return liveTransaction(this.db,()=>{
            const historical=new OutcomeRepository(this.db,this.campaign).find(command); if (historical) return historical;
            const existing=this.db.prepare('SELECT * FROM acceptance_preparations WHERE campaign=? AND operation_key=?').get(this.campaign,command.payload.preparationKey);
            const semantic=commandSemantics(command);
            if (existing) { if (existing.semantic!==semantic || existing.command_id!==command.commandId) fail('idempotency-key-reused'); if(existing.disposition==='displaced') fail('historical-command-displaced'); return { status:'prepared',inputs:JSON.parse(existing.inputs),candidate:JSON.parse(existing.candidate) }; }
            if (new AuthorityRepository(this.db,this.campaign).view('narrative-evidence')?.writable!==true) fail('acceptance-writes-disabled');
            const binding=new CampaignRepository(this.db).binding();
            if (inputs.storage?.nonce!==binding.nonce || inputs.storage?.generation!==binding.generation || inputs.storage?.incarnation!==binding.incarnation) fail('stale-storage-currentness');
            const set=new DraftRepository(this.db,this.campaign).load(command.payload.candidate.setId).set,revision=set.revisions.find(revision=>revision.id===set.selectedRevisionId);
            const candidate=canonicalAcceptanceCandidate(set,revision?.text ?? '');
            if (canonical(candidate)!==canonical(command.payload.candidate)) fail('stale-selection');
            this.db.prepare("INSERT INTO acceptance_preparations(campaign,operation_key,command_id,semantic,candidate,inputs,status) VALUES (?,?,?,?,?,?,'prepared')").run(this.campaign,command.payload.preparationKey,command.commandId,semantic,canonical(candidate),canonical(inputs));
            return { status:'prepared',candidate,inputs:JSON.parse(canonical(inputs)) };
        });
    }
    closedEffects(preparation) {
        const inputs=JSON.parse(preparation.inputs),steps=inputs.legacySteps ?? [];
        if (!Array.isArray(steps) || steps.length>2048) fail('invalid-closed-legacy-effects');
        for (const step of steps) {
            if (!step || typeof step.target!=='string' || !/^legacy\/[a-zA-Z0-9_.-]+\.json$/.test(step.target) || !/^(absent|sha256:[a-f0-9]{64})$/.test(step.beforeVersion) || !/^sha256:[a-f0-9]{64}$/.test(step.afterVersion) || typeof step.afterBase64!=='string') fail('invalid-closed-legacy-effect');
            const bytes=Buffer.from(step.afterBase64,'base64');
            if (bytes.toString('base64')!==step.afterBase64) fail('invalid-closed-effect-bytes');
            let value; try { value=JSON.parse(bytes.toString('utf8')); } catch { fail('invalid-legacy-remainder'); }
            const family=step.target.slice('legacy/'.length,-'.json'.length);
            if (family==='remainders') {
                if (!value || typeof value!=='object' || Array.isArray(value)) fail('invalid-legacy-remainder');
                for (const [name,remainder] of Object.entries(value)) assertLegacyRemainder(name,remainder);
            } else assertLegacyRemainder(family,value);
        }
        return steps;
    }
    commitEffects(command,preparation) {
        if (!this.db.inTransaction) fail('effects-require-core-transaction');
        const steps=this.closedEffects(preparation);
        if (!steps.length) return;
        this.db.prepare("INSERT INTO legacy_effect_batches VALUES (?,?,'pending')").run(this.campaign,command.commandId);
        steps.forEach((step,index)=>this.db.prepare("INSERT INTO legacy_effect_steps VALUES (?,?,?,?,?,?,?,'pending')").run(this.campaign,command.commandId,index,step.target,step.beforeVersion,step.afterVersion,canonical({ afterBase64:step.afterBase64 })));
    }
    pendingEffects() { return this.db.prepare("SELECT s.* FROM legacy_effect_steps s JOIN legacy_effect_batches b ON b.campaign=s.campaign AND b.command_id=s.command_id WHERE s.campaign=? AND b.status<>'completed' AND s.status<>'applied' ORDER BY s.command_id,s.ordinal").all(this.campaign); }
    markEffect(step,status) {
        liveTransaction(this.db,()=>{
            this.db.prepare('UPDATE legacy_effect_steps SET status=? WHERE campaign=? AND command_id=? AND ordinal=?').run(status,this.campaign,step.command_id,step.ordinal);
            if (status==='blocked') this.db.prepare("UPDATE legacy_effect_batches SET status='blocked' WHERE campaign=? AND command_id=?").run(this.campaign,step.command_id);
            else if (!this.db.prepare("SELECT 1 FROM legacy_effect_steps WHERE campaign=? AND command_id=? AND status<>'applied' LIMIT 1").get(this.campaign,step.command_id)) this.db.prepare("UPDATE legacy_effect_batches SET status='completed' WHERE campaign=? AND command_id=?").run(this.campaign,step.command_id);
        });
    }
}
