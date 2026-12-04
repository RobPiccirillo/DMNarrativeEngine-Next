import { fail } from './value.js';
import { parseStableId,getStableIdCampaign } from '@narrative/engine/contracts/identity';

export class InventoryRepository {
    constructor(db,campaign,allocator) { this.db=db; this.campaign=campaign; this.allocator=allocator; }
    create({ id,label,category=null,quantity,equipped=null,status=null,compartment=null,holder,holderKind,sequence }) {
        if (!Number.isFinite(quantity) || quantity<0 || typeof label!=='string' || equipped!==null && typeof equipped!=='boolean') fail('invalid-item');
        const expectedKind={ entity:['pc','npc','enemy'],place:['place'],'campaign-container':['container'] }[holderKind];
        const kind=this.db.prepare('SELECT kind FROM entities WHERE campaign=? AND id=? AND tombstone=0').get(this.campaign,holder)?.kind;
        if (!expectedKind?.includes(kind)) fail('invalid-item-holder');
        id ??= this.allocator.allocate('item',this.campaign);
        if(!parseStableId(id,'item') || getStableIdCampaign(id)!==this.campaign) fail('invalid-item');
        this.db.prepare('INSERT INTO items(campaign,id,label,category,quantity,equipped,status,compartment) VALUES (?,?,?,?,?,?,?,?)').run(this.campaign,id,label,category,quantity,equipped===null?null:Number(equipped),status,compartment);
        this.db.prepare('INSERT INTO item_ownership(campaign,item,holder,holder_kind,start_commit) VALUES (?,?,?,?,?)').run(this.campaign,id,holder,holderKind,sequence);
        return id;
    }
    page(holder,after='',limit=50) {
        if (!Number.isSafeInteger(limit) || limit<1 || limit>200) fail('invalid-page');
        return this.db.prepare('SELECT i.*,o.holder,o.holder_kind FROM item_ownership o JOIN items i ON i.campaign=o.campaign AND i.id=o.item WHERE o.campaign=? AND o.holder=? AND o.end_commit IS NULL AND i.id>? ORDER BY i.id LIMIT ?').all(this.campaign,holder,after,limit);
    }
    mutate(operation,sequence) {
        const row=this.db.prepare('SELECT * FROM items WHERE campaign=? AND id=? AND tombstone=0').get(this.campaign,operation.item) ?? fail('missing-canonical-item');
        if (row.version!==operation.expectedVersion) fail('item-version-conflict');
        if(operation.kind==='item.retire') {
            this.db.prepare('UPDATE items SET tombstone=1,version=version+1 WHERE campaign=? AND id=?').run(this.campaign,operation.item);
            this.db.prepare('UPDATE item_ownership SET end_commit=? WHERE campaign=? AND item=? AND end_commit IS NULL').run(sequence,this.campaign,operation.item);
        } else if (operation.kind==='item.update') {
            const { label,quantity,category=null,equipped=null,status=null,compartment=null }=operation;
            if (typeof label!=='string' || !Number.isFinite(quantity) || quantity<0 || equipped!==null && typeof equipped!=='boolean') fail('invalid-item');
            this.db.prepare('UPDATE items SET label=?,quantity=?,category=?,equipped=?,status=?,compartment=?,version=version+1 WHERE campaign=? AND id=?').run(label,quantity,category,equipped===null?null:Number(equipped),status,compartment,this.campaign,operation.item);
        } else if (operation.kind==='inventory.consume') {
            if (!Number.isFinite(operation.quantity) || operation.quantity<=0 || operation.quantity>row.quantity) fail('invalid-consumed-quantity');
            this.db.prepare('UPDATE items SET quantity=quantity-?,version=version+1 WHERE campaign=? AND id=?').run(operation.quantity,this.campaign,operation.item);
        } else if (operation.kind==='inventory.equip') {
            if (typeof operation.equipped!=='boolean') fail('invalid-equipment-state');
            this.db.prepare('UPDATE items SET equipped=?,version=version+1 WHERE campaign=? AND id=?').run(Number(operation.equipped),this.campaign,operation.item);
        } else if (operation.kind==='inventory.transfer') {
            const kind=this.db.prepare('SELECT kind FROM entities WHERE campaign=? AND id=? AND tombstone=0').get(this.campaign,operation.holder)?.kind;
            if (!({ entity:['pc','npc','enemy'],place:['place'],'campaign-container':['container'] })[operation.holderKind]?.includes(kind)) fail('invalid-item-holder');
            const owner=this.db.prepare('SELECT version FROM item_ownership WHERE campaign=? AND item=? AND end_commit IS NULL').get(this.campaign,operation.item) ?? fail('missing-item-owner');
            this.db.prepare('UPDATE item_ownership SET end_commit=? WHERE campaign=? AND item=? AND end_commit IS NULL').run(sequence,this.campaign,operation.item);
            this.db.prepare('INSERT INTO item_ownership VALUES (?,?,?,?,?,?,?)').run(this.campaign,operation.item,operation.holder,operation.holderKind,sequence,null,owner.version+1);
            this.db.prepare('UPDATE items SET version=version+1 WHERE campaign=? AND id=?').run(this.campaign,operation.item);
        } else fail('unsupported-inventory-command');
        return { id:operation.item,version:row.version+1 };
    }
}
