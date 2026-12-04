import { openLiveCampaignDb } from '../../db/liveCampaignDb.js';
import { assetReferences } from '../../lib/legacyAssetReferences.js';
import { fail } from './value.js';

/** Backup closure includes retained original/replacement/draft wording, not only current turns. */
export function canonicalAssetReferences(db,campaign) {
    const references=new Set();
    for(const [table,columns] of [['turn_revisions','text,user_text'],['draft_revisions','text'],['draft_sets','source_action'],['draft_attempts','visible_abort_text']]) {
        let after=0;
        for(;;) {
            const rows=db.prepare(`SELECT rowid AS cursor,${columns} FROM ${table} WHERE campaign=? AND rowid>? ORDER BY rowid LIMIT 200`).all(campaign,after);
            for(const row of rows) for(const [column,value] of Object.entries(row)) if(column!=='cursor' && typeof value==='string') for(const reference of assetReferences(value,true)) references.add(reference);
            if(rows.length<200) break;
            after=rows.at(-1).cursor;
        }
    }
    return [...references].sort();
}
export function inspectCanonicalAssetReferences(file) {
    const db=openLiveCampaignDb({ file,mode:'inspect-readonly' });
    try { const campaign=db.prepare('SELECT id FROM campaigns').get()?.id ?? fail('missing-canonical-campaign'); return canonicalAssetReferences(db,campaign); }
    finally { db.close(); }
}
