import { liveTransaction } from '../../db/liveCampaignDb.js';
import { CORE_DOMAINS, fail } from './value.js';

export class CampaignRepository {
    constructor(db) { this.db = db; }
    allocate(kind, campaign) {
        if (!this.db.inTransaction) fail('identity-allocation-requires-transaction');
        return this.db.prepare('SELECT live_new_id(?,?,lower(hex(randomblob(16)))) AS id').get(kind,campaign ?? '').id;
    }
    initialize({ adoptionDigest, incarnation, generation, nonce, displayName = '' }) {
        return liveTransaction(this.db, () => {
            if (this.db.prepare('SELECT 1 FROM campaigns').get()) fail('campaign-already-initialized');
            const campaign = this.allocate('campaign');
            this.db.prepare('INSERT INTO campaigns(id,adoption_digest,display_name) VALUES (?,?,?)').run(campaign,adoptionDigest,displayName);
            this.db.prepare("INSERT INTO campaign_storage(campaign,incarnation,generation,nonce,gate) VALUES (?,?,?,?,'candidate')").run(campaign,incarnation,generation,nonce);
            this.db.prepare('INSERT INTO canonical_head(campaign) VALUES (?)').run(campaign);
            for (const domain of CORE_DOMAINS) this.db.prepare("INSERT INTO domain_authority(campaign,domain,stage,owner,epoch,control_generation) VALUES (?,?,'shadow','legacy-runtime',1,0)").run(campaign,domain);
            return campaign;
        });
    }
    binding() { return this.db.prepare('SELECT c.id AS campaignId,c.adoption_digest AS adoptionDigest,s.incarnation,s.generation,s.nonce,s.gate,s.commit_high_water FROM campaigns c JOIN campaign_storage s ON c.id=s.campaign').get() ?? fail('missing-campaign-binding'); }
    nextCommit(campaign,kind,commandId = null) {
        if (!this.db.inTransaction) fail('commit-requires-transaction');
        const parent = this.db.prepare('SELECT sequence FROM canonical_head WHERE campaign=?').get(campaign)?.sequence ?? null;
        const sequence = this.db.prepare('UPDATE campaign_storage SET commit_high_water=commit_high_water+1 WHERE campaign=? RETURNING commit_high_water').get(campaign)?.commit_high_water ?? fail('missing-campaign-binding');
        this.db.prepare('INSERT INTO commits VALUES (?,?,?,?,?)').run(campaign,sequence,parent,kind,commandId);
        this.db.prepare('UPDATE canonical_head SET sequence=?,version=version+1 WHERE campaign=?').run(sequence,campaign);
        return sequence;
    }
}
