import { fail } from './value.js';
import { parseStableId,getStableIdCampaign } from '@narrative/engine/contracts/identity';

export class IdentityRepository {
    constructor(db,campaign,allocator) { this.db=db; this.campaign=campaign; this.allocator=allocator; }
    create({ id,kind,name,controller='none',primaryPc=false,aliases=[] }) {
        if (!this.db.inTransaction || typeof name!=='string') fail('invalid-entity');
        if (primaryPc && (kind!=='pc' || controller!=='human')) fail('invalid-primary-pc');
        id ??= this.allocator.allocate('entity',this.campaign);
        if(!parseStableId(id,'entity') || getStableIdCampaign(id)!==this.campaign || !Array.isArray(aliases) || aliases.some(alias=>typeof alias!=='string') || new Set(aliases).size!==aliases.length) fail('invalid-entity');
        this.db.prepare('INSERT INTO entities(campaign,id,kind,name) VALUES (?,?,?,?)').run(this.campaign,id,kind,name);
        this.db.prepare('INSERT INTO entity_control(campaign,entity,controller,primary_pc) VALUES (?,?,?,?)').run(this.campaign,id,controller,Number(primaryPc));
        aliases.forEach((alias,ordinal)=>this.db.prepare('INSERT INTO entity_aliases VALUES (?,?,?,?,?)').run(this.campaign,id,alias,'host-creation',ordinal));
        return id;
    }
    get(id) { return this.db.prepare('SELECT e.*,c.controller,c.primary_pc FROM entities e JOIN entity_control c ON c.campaign=e.campaign AND c.entity=e.id WHERE e.campaign=? AND e.id=?').get(this.campaign,id) ?? fail('missing-canonical-entity'); }
    setControl({ entity,controller,expectedVersion }) {
        const row=this.get(entity),control=this.db.prepare('SELECT version FROM entity_control WHERE campaign=? AND entity=?').get(this.campaign,entity);
        if(row.tombstone || control.version!==expectedVersion) fail('control-version-conflict');
        if(!['human','engine','none'].includes(controller) || row.primary_pc && controller!=='human' || ['place','container'].includes(row.kind) && controller!=='none') fail('invalid-entity-control');
        this.db.prepare('UPDATE entity_control SET controller=?,version=version+1 WHERE campaign=? AND entity=?').run(controller,this.campaign,entity);
        return { id:entity,key:entity+':control',version:control.version+1 };
    }
    retire({ entity,expectedVersion }) {
        const row=this.get(entity);
        if(row.version!==expectedVersion || row.tombstone) fail('identity-version-conflict');
        if(row.primary_pc || this.db.prepare('SELECT 1 FROM item_ownership WHERE campaign=? AND holder=? AND end_commit IS NULL LIMIT 1').get(this.campaign,entity) || this.db.prepare('SELECT 1 FROM presence WHERE campaign=? AND place=? LIMIT 1').get(this.campaign,entity)) fail('entity-still-in-use');
        this.db.prepare('UPDATE entities SET tombstone=1,version=version+1 WHERE campaign=? AND id=?').run(this.campaign,entity);
        this.db.prepare('UPDATE presence SET place=NULL,feature=NULL,on_stage=0,on_stage_order=NULL,version=version+1 WHERE campaign=? AND entity=?').run(this.campaign,entity);
        return { id:entity,version:row.version+1 };
    }
    claimAlias(kind,alias,id,commandId) {
        if(typeof alias!=='string' || !alias || alias.startsWith('sid:')) fail('invalid-new-record-alias');
        this.db.prepare('INSERT INTO runtime_aliases VALUES (?,?,?,?,?)').run(this.campaign,kind,alias,id,commandId);
    }
    update({ entity,name,aliases,expectedVersion }) {
        const row=this.get(entity);
        if (row.version!==expectedVersion || row.tombstone) fail('identity-version-conflict');
        if (typeof name!=='string' || !Array.isArray(aliases) || aliases.some(alias=>typeof alias!=='string') || new Set(aliases).size!==aliases.length) fail('invalid-entity-identity');
        this.db.prepare('UPDATE entities SET name=?,version=version+1 WHERE campaign=? AND id=?').run(name,this.campaign,entity);
        this.db.prepare('DELETE FROM entity_aliases WHERE campaign=? AND entity=?').run(this.campaign,entity);
        aliases.forEach((alias,ordinal)=>this.db.prepare('INSERT INTO entity_aliases(campaign,entity,alias,source,ordinal) VALUES (?,?,?,?,?)').run(this.campaign,entity,alias,'host-command',ordinal));
        return { id:entity,version:row.version+1 };
    }
    bind({ manifest,source,sourceVersion,locator,kind,compatibilityRef=null,id,decision }) {
        this.db.prepare('INSERT INTO identity_adoptions VALUES (?,?,?,?,?,?,?,?,?)').run(this.campaign,manifest,source,sourceVersion,locator,kind,compatibilityRef,id,decision);
    }
    resolve(reference,kind) {
        const rows=this.db.prepare('SELECT DISTINCT canonical_id FROM identity_adoptions WHERE campaign=? AND compatibility_ref=? AND kind=? LIMIT 2').all(this.campaign,reference,kind);
        if (rows.length!==1) fail('ambiguous-or-unbound-identity');
        return rows[0].canonical_id;
    }
}
