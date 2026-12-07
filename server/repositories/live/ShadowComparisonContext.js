import { readShadowRefreshEvidence } from './ShadowRefreshEvidence.js';
import { auditShadowCoreHistory } from './ShadowCoreHistoryAudit.js';
import { sealedSources } from '../../services/canonicalAdoption/source.js';
import { closedLegacyOperationDigest,recordedLegacyOperations } from '../../services/canonicalAdoption/legacyOperationFacts.js';
import { canonical,fail } from './value.js';
import { retainedLegacyLifecycleBinding } from './AdoptedLegacyJournalRepository.js';
import { auditShadowOperationalHistory } from './ShadowOperationalHistoryAudit.js';

/** Read-only comparison context. The immutable adoption ledger is checked against
 * its original sealed baseline; later identities require closed projection evidence. */
export function createShadowComparisonContext({ db,campaign,input,baselineSnapshot,ledgerMappings,add }) {
    const baseline=sealedSources(baselineSnapshot),anchor=JSON.parse(db.prepare("SELECT evidence FROM adoption_decisions WHERE campaign=? AND id='legacy-head-binding'").get(campaign)?.evidence ?? 'null');
    if(!anchor || baseline.manifest.digest!==anchor.sourceManifest) fail('shadow-comparison-baseline-mismatch');
    const equal=(code,locator,a,b)=>{ if(canonical(a)!==canonical(b)) add(code,locator); };
    const lineage=retainedLegacyLifecycleBinding(db,campaign) ?? JSON.parse(db.prepare("SELECT evidence FROM adoption_decisions WHERE campaign=? AND id='legacy-lifecycle-binding'").get(campaign)?.evidence ?? 'null');
    const drafts=input.documents.get('drafts');
    equal('shadow-lifecycle-instance-mismatch','$',drafts?.campaignInstance ?? null,lineage?.campaignInstance ?? null);
    equal('shadow-storage-token-mismatch','$',drafts?.storageGuard?.token ?? null,lineage?.storageToken ?? null);
    for(const row of ledgerMappings) {
        const source=baseline.manifest.sources.find(source=>source.path===row.source && source.presence==='present');
        if(row.manifest!==baseline.manifest.digest || !source || row.source_version!==source.hash) add('mapping-source-mismatch',row.locator);
    }
    const journalSource=input.manifest.sources.find(row=>row.family==='acceptance'),facts=recordedLegacyOperations(input.documents.get('acceptance'),journalSource?.hash),byKey=new Map(facts.map(row=>[row.key,row]));
    const operations=db.prepare('SELECT * FROM shadow_operations WHERE campaign=? ORDER BY ordinal').all(campaign),projected=operations.filter(row=>row.projected_commit!==null);
    equal('shadow-operation-source-coverage-mismatch','$',operations.map(row=>[row.operation_key,row.closed_digest]),facts.map(row=>[row.key,row.closedDigest]));
    for(const row of projected) {
        const source=byKey.get(row.operation_key);
        if(!source || closedLegacyOperationDigest(source.record)!==row.closed_digest || !['projected','compared'].includes(row.status)) add('shadow-projection-source-conflict',row.operation_key);
    }
    const refreshes=readShadowRefreshEvidence(db,campaign,add);
    const mappings=[],aliases=new Map(),append=row=>{
        mappings.push(row);
        if(row.compatibility_ref===null || row.compatibility_ref===undefined) return;
        const key=JSON.stringify([row.kind,row.compatibility_ref]),ids=aliases.get(key) ?? new Set(); ids.add(row.canonical_id); aliases.set(key,ids);
    };
    for(const row of [...ledgerMappings,...db.prepare('SELECT kind,canonical_id,compatibility_ref FROM shadow_identity_bindings WHERE campaign=?').all(campaign)]) append(row);
    const resolve=(reference,kind)=>{
        const ids=aliases.get(JSON.stringify([kind,reference]));
        if(ids?.size!==1) { add('mapping-missing-or-ambiguous',kind+':'+reference); return null; }
        return [...ids][0];
    };
    // Scene aliases are independently derived from closed source receipts, never
    // from the SQL scene-alias table being checked.
    for(const row of projected.filter(row=>row.kind==='acceptance')) {
        const record=JSON.parse(row.record),turn=resolve(record.frozen.candidate.turnReference,'turn');
        append({ kind:'turn',canonical_id:turn,compatibility_ref:String(record.sceneNumber).padStart(3,'0') });
    }
    for(const alias of db.prepare('SELECT kind,canonical_id,alias AS compatibility_ref,command_id FROM runtime_aliases WHERE campaign=?').all(campaign)) {
        const receipt=db.prepare('SELECT s.commit_sequence FROM change_sets s JOIN change_set_records r ON r.campaign=s.campaign AND r.change_set=s.id WHERE s.campaign=? AND s.command_id=? AND r.record_id=?').get(campaign,alias.command_id,alias.canonical_id);
        if(!receipt || !projected.some(row=>row.projected_commit===receipt.commit_sequence) && !refreshes.some(row=>row.commit_sequence===receipt.commit_sequence && row.command_id===alias.command_id)) add('shadow-runtime-alias-without-projection',alias.compatibility_ref);
        append(alias);
    }
    const refreshedContainer=refreshes.find(row=>row.container_id),collectionBinding=db.prepare('SELECT * FROM shadow_collection_holders WHERE campaign=?').get(campaign) ?? (refreshedContainer?{ operation_key:refreshedContainer.refresh_key,container_id:refreshedContainer.container_id,refresh:true }:null);
    if(collectionBinding && !collectionBinding.refresh) {
        const operation=projected.find(row=>row.operation_key===collectionBinding.operation_key),witness=operation?.source_witness?JSON.parse(operation.source_witness):null;
        const changes=db.prepare('SELECT 1 FROM change_sets s JOIN change_set_records r ON r.campaign=s.campaign AND r.change_set=s.id WHERE s.campaign=? AND s.commit_sequence=? AND r.domain=? AND r.record_id=?').get(campaign,operation?.projected_commit ?? null,'identity-control',collectionBinding.container_id);
        if(!operation || collectionBinding.source_path!==witness?.stateSource?.path || collectionBinding.source_version!==witness?.stateSource?.version || !changes) add('shadow-collection-holder-binding-mismatch','$');
    }
    const by=(family,locator,kind)=>{
        let reference;
        if(family==='state') {
            if(locator==='$/context/playerCharacter') reference=input.documents.get('state').context.playerCharacter?.id;
            else if(locator.startsWith('$/context/inventoryItems/')) reference=input.documents.get('state').context.inventoryItems?.[Number(locator.split('/').at(-1))]?.id;
            else if(locator==='$/context/inventoryItems:collection-holder') {
                const rows=ledgerMappings.filter(row=>row.kind==='entity' && row.locator===locator);
                if(rows.length===1) return rows[0].canonical_id;
                if(collectionBinding) return collectionBinding.container_id;
            }
        } else if(family==='drafts') reference=locator.slice(locator.indexOf('/')+1);
        else if(locator.startsWith('$/')) reference=input.documents.get(family)?.[Number(locator.slice(2))]?.id;
        return reference?resolve(reference,kind):(add('mapping-missing-or-ambiguous',family+locator),null);
    };
    const operational=auditShadowOperationalHistory({ db,campaign,add });
    const core=auditShadowCoreHistory({ baseline,currentDocuments:input.documents,operations:[...projected,...refreshes].sort((a,b)=>a.projected_commit-b.projected_commit),resolve,collectionBinding,resolveCollection:()=>by('state','$/context/inventoryItems:collection-holder','entity'),db,campaign,add,additionalStateWrites:operational.nativeStateWrites,additionalLifecycleWrites:operational.restoreWrites });
    return { baseline,anchor,mappings,by,core,operational,records:core.records,operations:projected,refreshes,manifest:baseline.manifest.digest };
}
