import { fail } from './value.js';

export class HealthRepository {
    constructor(db,campaign) { this.db=db; this.campaign=campaign; }
    put({ entity,resource,current,maximum,expectedVersion=null }) {
        const kind=this.db.prepare('SELECT kind FROM entities WHERE campaign=? AND id=? AND tombstone=0').get(this.campaign,entity)?.kind;
        if (!['pc','npc','enemy'].includes(kind)) fail('invalid-health-entity');
        if(resource==='barrier' && kind!=='enemy') fail('barrier-requires-enemy');
        if (!Number.isFinite(current) || !Number.isFinite(maximum) || current<0 || maximum<current) fail('invalid-health-resource');
        const row=this.db.prepare('SELECT version FROM health_resources WHERE campaign=? AND entity=? AND resource=?').get(this.campaign,entity,resource);
        if ((row?.version ?? null)!==expectedVersion) fail('health-version-conflict');
        this.db.prepare('INSERT INTO health_resources VALUES (?,?,?,?,?,?) ON CONFLICT(campaign,entity,resource) DO UPDATE SET current=excluded.current,maximum=excluded.maximum,version=excluded.version').run(this.campaign,entity,resource,current,maximum,(row?.version ?? 0)+1);
    }
    condition({ entity,code,value,sequence=null,ordinal=0,expectedVersion=null }) {
        if (typeof value!=='string' || typeof code!=='string') fail('invalid-condition');
        const entityKind=this.db.prepare('SELECT kind FROM entities WHERE campaign=? AND id=? AND tombstone=0').get(this.campaign,entity)?.kind;
        if (!['pc','npc','enemy'].includes(entityKind)) fail('invalid-condition-entity');
        if (entityKind!=='enemy' && code==='legacy-condition' && !['healthy','wounded','critical','dead'].includes(value)) fail('invalid-legacy-condition');
        if (!Number.isSafeInteger(ordinal) || ordinal<0) fail('invalid-condition-order');
        const current=this.db.prepare('SELECT version FROM conditions WHERE campaign=? AND entity=? AND code=? AND ended_commit IS NULL').get(this.campaign,entity,code);
        if ((current?.version ?? null)!==expectedVersion) fail('condition-version-conflict');
        if (current) {
            if (sequence===null) fail('condition-update-requires-commit');
            this.db.prepare('UPDATE conditions SET ended_commit=? WHERE campaign=? AND entity=? AND code=? AND ended_commit IS NULL').run(sequence,this.campaign,entity,code);
        }
        const version=this.db.prepare('SELECT coalesce(max(version),0)+1 version FROM conditions WHERE campaign=? AND entity=? AND code=?').get(this.campaign,entity,code).version;
        this.db.prepare('INSERT INTO conditions(campaign,entity,code,value,active_commit,ordinal,version) VALUES (?,?,?,?,?,?,?)').run(this.campaign,entity,code,value,sequence,ordinal,version);
        return { id:entity,key:entity+':'+code,version };
    }
    removeCondition({ entity,code,expectedVersion },sequence) {
        if(!this.db.prepare('SELECT 1 FROM entities WHERE campaign=? AND id=? AND tombstone=0').get(this.campaign,entity)) fail('invalid-condition-entity');
        const row=this.db.prepare('SELECT version FROM conditions WHERE campaign=? AND entity=? AND code=? AND ended_commit IS NULL').get(this.campaign,entity,code);
        if (!row || row.version!==expectedVersion) fail('condition-version-conflict');
        this.db.prepare('UPDATE conditions SET ended_commit=? WHERE campaign=? AND entity=? AND code=? AND ended_commit IS NULL').run(sequence,this.campaign,entity,code);
        return { id:entity,key:entity+':'+code,version:row.version+1 };
    }
    get(entity) { return { resources:this.db.prepare('SELECT resource,current,maximum,version FROM health_resources WHERE campaign=? AND entity=?').all(this.campaign,entity),conditions:this.db.prepare('SELECT code,value,version FROM conditions WHERE campaign=? AND entity=? AND ended_commit IS NULL').all(this.campaign,entity) }; }
}
