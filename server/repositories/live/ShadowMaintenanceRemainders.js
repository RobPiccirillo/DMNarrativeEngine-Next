import { strip } from '../../services/canonicalAdoption/fields.js';
import { assertLegacyRemainder } from '../../services/canonicalAuthority/remainderFields.js';
import { CoreSplitRepository } from './CoreSplitRepository.js';
import { fail } from './value.js';

/** Reconcile only residual fields from the exact recorded maintenance bytes. */
export function prepareShadowMaintenanceRemainders({ db,campaign,record,remainders }) {
    const after=structuredClone(remainders),split=new CoreSplitRepository(db,campaign);
    for(const [family,value] of Object.entries(after)) assertLegacyRemainder(family,value);
    for(const operation of record.operations) {
        if(operation.target==='archive') {
            const text=operation.afterBase64===null?'':Buffer.from(operation.afterBase64,'base64').toString('utf8');
            after['archive.presentation']=[...text.matchAll(/^## SCENE (\d+)\r?\n([\s\S]*?)\*\*\[USER\]\*\*/gm)].map(match=>({ compatibilityRef:match[1],header:match[2] }));
        } else {
            const family={ index:'archive.index',chapters:'archive.chapters',timeline:'timeline' }[operation.target] ?? fail('unsupported-shadow-maintenance-target');
            if(operation.afterBase64===null) delete after[family];
            else {
                const value=JSON.parse(Buffer.from(operation.afterBase64,'base64'));
                after[family]=operation.target==='index'?value.map(row=>({ compatibilityRef:row.sceneId,...strip(row,['sceneId','acceptanceCommandId','revisionId','contentHash']) })):value;
            }
            if(operation.target==='index') {
                db.prepare("DELETE FROM legacy_core_layout WHERE campaign=? AND family='archive.index'").run(campaign);
                const rows=operation.afterBase64===null?[]:JSON.parse(Buffer.from(operation.afterBase64,'base64'));
                rows.forEach((row,index)=>{
                    const turn=db.prepare('SELECT turn_id FROM turn_scene_aliases WHERE campaign=? AND display_alias=?').get(campaign,row.sceneId)?.turn_id ?? fail('unbound-shadow-index-scene');
                    split.layout(family,'rows/'+index,row,['sceneId','acceptanceCommandId','revisionId','contentHash'],{ type:'index',turn,scene:row.sceneId });
                });
            }
        }
    }
    for(const [family,value] of Object.entries(after)) assertLegacyRemainder(family,value);
    return after;
}
