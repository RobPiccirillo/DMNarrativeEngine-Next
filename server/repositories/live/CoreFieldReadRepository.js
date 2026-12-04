import { CoreSplitRepository } from './CoreSplitRepository.js';
import { fail } from './value.js';
import { parseStableId,getStableIdCampaign } from '@narrative/engine/contracts/identity';

export function coreFieldReadCapability(db,campaign) {
    const aliases=new CoreSplitRepository(db,campaign);
    return Object.freeze({
        enforceControlWrites:db.prepare("SELECT count(*) n FROM domain_authority WHERE campaign=? AND stage IN('sqlite','retired')").get(campaign).n===6,
        resolve:(alias,kind)=>{
            if(parseStableId(alias,kind) && getStableIdCampaign(alias)===campaign && (kind==='entity'?db.prepare('SELECT 1 FROM entities WHERE campaign=? AND id=?').get(campaign,alias):kind==='item'?db.prepare('SELECT 1 FROM items WHERE campaign=? AND id=?').get(campaign,alias):null)) return alias;
            const issued=db.prepare('SELECT canonical_id FROM runtime_aliases WHERE campaign=? AND kind=? AND alias=?').get(campaign,kind,alias);
            return issued?.canonical_id ?? aliases.resolve(alias,kind);
        },
        identity:id=>db.prepare('SELECT * FROM entities WHERE campaign=? AND id=?').get(campaign,id) ?? fail('missing-canonical-entity'),
        item:id=>db.prepare('SELECT * FROM items WHERE campaign=? AND id=?').get(campaign,id) ?? fail('missing-canonical-item'),
        health:(entity,resource)=>db.prepare('SELECT * FROM health_resources WHERE campaign=? AND entity=? AND resource=?').get(campaign,entity,resource) ?? null,
        conditions:entity=>db.prepare('SELECT * FROM conditions WHERE campaign=? AND entity=? AND ended_commit IS NULL ORDER BY ordinal').all(campaign,entity),
        presence:entity=>db.prepare('SELECT * FROM presence WHERE campaign=? AND entity=?').get(campaign,entity) ?? null,
        player:()=>db.prepare('SELECT entity FROM entity_control WHERE campaign=? AND primary_pc=1').get(campaign)?.entity ?? fail('explicit-player-required'),
    });
}
