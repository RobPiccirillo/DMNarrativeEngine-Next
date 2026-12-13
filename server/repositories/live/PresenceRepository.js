import { fail } from './value.js';

export class PresenceRepository {
    constructor(db,campaign) { this.db=db; this.campaign=campaign; }
    put({ entity,place=null,feature=null,onStage=null,onStageOrder=null,expectedVersion=null }) {
        if (!['pc','npc','enemy'].includes(this.db.prepare('SELECT kind FROM entities WHERE campaign=? AND id=? AND tombstone=0').get(this.campaign,entity)?.kind)) fail('invalid-presence-entity');
        const row=this.db.prepare('SELECT version FROM presence WHERE campaign=? AND entity=?').get(this.campaign,entity);
        if ((row?.version ?? null)!==expectedVersion) fail('presence-version-conflict');
        if (place && this.db.prepare('SELECT kind FROM entities WHERE campaign=? AND id=? AND tombstone=0').get(this.campaign,place)?.kind!=='place') fail('presence-target-not-place');
        if (onStage!==null && typeof onStage!=='boolean') fail('invalid-presence');
        if (feature!==null && typeof feature!=='string' || onStageOrder!==null && (!Number.isSafeInteger(onStageOrder) || onStageOrder<0 || onStage!==true)) fail('invalid-presence');
        this.db.prepare('INSERT INTO presence(campaign,entity,place,feature,on_stage,version,on_stage_order) VALUES (?,?,?,?,?,?,?) ON CONFLICT(campaign,entity) DO UPDATE SET place=excluded.place,feature=excluded.feature,on_stage=excluded.on_stage,version=excluded.version,on_stage_order=excluded.on_stage_order').run(this.campaign,entity,place,feature,onStage===null?null:Number(onStage),(row?.version ?? 0)+1,onStageOrder);
    }
    get(entity) { return this.db.prepare('SELECT * FROM presence WHERE campaign=? AND entity=?').get(this.campaign,entity) ?? null; }
}
