import { randomUUID } from 'node:crypto';
import { liveTransaction, liveIntegrity } from '../../db/liveCampaignDb.js';
import { CampaignRepository } from './CampaignRepository.js';
import { CanonicalRepository } from './CanonicalRepository.js';
import { IdentityRepository } from './IdentityRepository.js';
import { PresenceRepository } from './PresenceRepository.js';
import { HealthRepository } from './HealthRepository.js';
import { InventoryRepository } from './InventoryRepository.js';
import { canonical,digest,fail,storyHash } from './value.js';
import { importNarrativeHistory } from './NarrativeImportRepository.js';
import { CoreSplitRepository } from './CoreSplitRepository.js';
import { sealedSources,assertUniqueRows,validateMirrors,enemySourceDisposition } from '../../services/canonicalAdoption/source.js';
import { sourceAliases,legacyInventoryLines } from '../../services/canonicalAdoption/fields.js';

export function importCanonicalSnapshot({ db,snapshot,incarnation=randomUUID(),generation=randomUUID(),nonce=randomUUID() }) {
    const input=sealedSources(snapshot),{ manifest,documents }=input,{ state,context,pc }=validateMirrors(documents);
    const allocator=new CampaignRepository(db);
    let adoptionDigest=digest({ format:'canonical-adoption-v1',manifest:manifest.digest,incarnation,tool:'phase4.v1',policy:'explicit-occurrence-v1' });
    return liveTransaction(db,()=>{
        const campaign=allocator.initialize({ adoptionDigest,incarnation,generation,nonce,displayName:documents.get('metadata')?.name ?? '' });
        const identity=new IdentityRepository(db,campaign,allocator),presence=new PresenceRepository(db,campaign),health=new HealthRepository(db,campaign),inventory=new InventoryRepository(db,campaign,allocator),narrative=new CanonicalRepository(db,campaign,allocator);
        const decision='explicit-occurrence-v1';
        db.prepare('INSERT INTO adoption_decisions VALUES (?,?,?)').run(campaign,decision,canonical({ manifest:manifest.digest,policy:'source occurrence allocates identity; references require unique explicit collection keys' }));
        for (const source of manifest.sources.filter(source=>source.presence==='present')) db.prepare('INSERT INTO adoption_sources VALUES (?,?,?,?,?)').run(campaign,manifest.digest,source.path,source.hash,source.bytes);
        const bind=(family,locator,kind,id,reference=null,mappingDecision=decision)=>{
            const source=manifest.sources.find(source=>source.family===family && source.presence==='present') ?? fail('missing-mapping-source');
            identity.bind({ manifest:manifest.digest,source:source.path,sourceVersion:source.hash,locator,kind,id,compatibilityRef:reference,decision:mappingDecision });
            return id;
        };
        const refs=new Map();
        const addEntity=(family,locator,row,kind,controller)=>{
            const id=bind(family,locator,'entity',identity.create({ kind,name:(kind==='enemy'?row.displayName:row.name) ?? '',controller,primaryPc:kind==='pc' }),row.id ?? null);
            if (row.id) { if (refs.has(row.id)) fail('ambiguous-cross-collection-reference'); refs.set(row.id,id); }
            const aliases=sourceAliases(row.aliases);
            if (!Array.isArray(aliases) || aliases.some(alias=>typeof alias!=='string')) fail('invalid-identity-alias');
            aliases.forEach((alias,ordinal)=>db.prepare('INSERT INTO entity_aliases VALUES (?,?,?,?,?)').run(campaign,id,alias,family+locator,ordinal));
            if (['pc','npc'].includes(kind) && row.condition!==undefined) health.condition({ entity:id,code:'legacy-condition',value:row.condition });
            return id;
        };
        const pcId=pc?addEntity('state','$/context/playerCharacter',pc,'pc','human'):null;
        for (const family of ['npcs','locations']) {
            const rows=documents.get(family) ?? []; assertUniqueRows(rows);
            rows.forEach((row,index)=>{
                if (typeof row.name!=='string') fail('invalid-entity-name');
                addEntity(family,`$/${index}`,row,family==='npcs'?'npc':'place',family==='npcs'?'engine':'none');
            });
        }
        const place=context.currentPlaceId==null?null:refs.get(context.currentPlaceId) ?? fail('unbound-presence-place');
        if (!pcId && (place!==null || context.currentFeature!=null)) fail('presence-without-explicit-pc');
        if (pcId && (Object.hasOwn(context,'currentPlaceId') || Object.hasOwn(context,'currentFeature'))) presence.put({ entity:pcId,place,feature:context.currentFeature ?? null });
        const onStage=state.onStageNpcIds;
        if (onStage!==undefined) {
            db.prepare('UPDATE campaign_storage SET on_stage_known=1,on_stage_version=1 WHERE campaign=?').run(campaign);
            if (!Array.isArray(onStage) || new Set(onStage).size!==onStage.length) fail('invalid-on-stage-source');
            for (const ref of onStage) { const entity=refs.get(ref) ?? fail('unbound-on-stage-entity'); if (identity.get(entity).kind!=='npc') fail('invalid-on-stage-entity'); }
            for (const npc of documents.get('npcs') ?? []) {
                const entity=refs.get(npc.id),ordinal=onStage.indexOf(npc.id);
                presence.put({ entity,onStage:ordinal>=0 });
                db.prepare('UPDATE presence SET on_stage_order=? WHERE campaign=? AND entity=?').run(ordinal>=0?ordinal:null,campaign,entity);
            }
        }
        if (pcId && context.characterProfileData?.hp) health.put({ entity:pcId,resource:'hp',current:context.characterProfileData.hp.current,maximum:context.characterProfileData.hp.max });
        const genesis=allocator.nextCommit(campaign,'import');
        const itemRows=context.inventoryItems ?? []; assertUniqueRows(itemRows);
        let container;
        if (itemRows.length && !pcId) container=bind('state','$/context/inventoryItems:collection-holder','entity',identity.create({ kind:'container',name:'',controller:'none' }));
        itemRows.forEach((row,index)=>{
            if (row.holderId!==undefined || row.ownerId!==undefined || row.entityId!==undefined) fail('unreviewed-item-holder-encoding');
            const id=inventory.create({ label:row.name,category:row.category ?? null,quantity:row.qty,equipped:row.equipped ?? null,status:row.status ?? null,compartment:row.locationTag ?? null,holder:pcId ?? container,holderKind:pcId?'entity':'campaign-container',sequence:genesis });
            bind('state',`$/context/inventoryItems/${index}`,'item',id,row.id);
        });
        const enemySources=enemySourceDisposition(input);
        if (enemySources.evidence) db.prepare('INSERT INTO adoption_decisions VALUES (?,?,?)').run(campaign,'enemy-storage-disposition',canonical(enemySources.evidence));
        for (const family of enemySources.families) {
            const value=documents.get(family);
            assertUniqueRows(value);
            value.forEach((row,index)=>{
                const id=addEntity(family,`$/${index}`,row,'enemy','engine');
                for (const [resource,current,maximum] of [['hp','currentHp','maxHp'],['barrier','currentBarrier','maxBarrier']]) {
                    if (row[current]!==undefined || row[maximum]!==undefined) health.put({ entity:id,resource,current:row[current],maximum:row[maximum] });
                }
                if (row.conditions!==undefined) { if (!Array.isArray(row.conditions)) fail('invalid-enemy-conditions'); row.conditions.forEach((code,ordinal)=>health.condition({ entity:id,code,value:code,ordinal })); }
            });
        }
        const drafts=documents.get('drafts'),journal=documents.get('acceptance'),ids=new Map();
        db.prepare('INSERT INTO adoption_decisions VALUES (?,?,?)').run(campaign,'legacy-lifecycle-binding',canonical({ sourceManifest:manifest.digest,campaignInstance:drafts?.campaignInstance ?? null,storageToken:drafts?.storageGuard?.token ?? null }));
        const map=(family,locator,kind,reference)=>{ if (ids.has(reference)) return ids.get(reference); const id=bind(family,locator,kind,allocator.allocate(kind,campaign),reference); ids.set(reference,id); return id; };
        for (const set of drafts?.sets ?? []) {
            const id=map('drafts',`sets/${set.id}`,'draft',set.id),turn=map('drafts',`sets/${set.id}/turn`,'turn',set.turnReference);
            db.prepare('INSERT INTO draft_sets(campaign,id,turn_id,source_message,assistant_message,source_action,expected_head,state,active,conflict) VALUES (?,?,?,?,?,?,?,?,0,?)').run(campaign,id,turn,set.sourceMessageId,set.assistantMessageId,set.archivedUserText,set.expectedHead,set.state,set.conflict ?? null);
            for (const attempt of set.attempts) { map('drafts',`attempts/${attempt.id}`,'generation-attempt',attempt.id); map('drafts',`calls/${attempt.callReference}`,'model-call',attempt.callReference); }
            for (const revision of set.revisions) map('drafts',`revisions/${revision.id}`,'revision',revision.id);
            set.attempts.forEach((attempt,index)=>db.prepare('INSERT INTO draft_attempts(campaign,id,draft,ordinal,kind,status,source_revision,source_attempt,generation_position,profile_id,call_reference,model_alias) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(campaign,ids.get(attempt.id),id,index,attempt.kind,attempt.status,ids.get(attempt.sourceRevisionId) ?? null,ids.get(attempt.sourceAttemptId) ?? null,attempt.generationPosition ?? null,attempt.profileId,ids.get(attempt.callReference),attempt.modelAlias ?? null));
            set.revisions.forEach((revision)=>db.prepare('INSERT INTO draft_revisions(campaign,id,draft,attempt,ordinal,text,hash,parent,kind,generation_position,metadata_version,scene_stakes,tag_present,provenance_kind) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(campaign,ids.get(revision.id),id,ids.get(revision.attemptId) ?? null,set.revisionOrder.indexOf(revision.id),revision.text,revision.hash,ids.get(revision.parentRevisionId) ?? null,revision.reason,revision.generationPosition ?? null,revision.metadata?.version ?? null,revision.metadata?.sceneStakes ?? null,revision.metadata?.tagPresent===undefined?null:Number(revision.metadata.tagPresent),revision.provenance));
            db.prepare('INSERT INTO draft_selection VALUES (?,?,?,?,?)').run(campaign,id,ids.get(set.selectedRevisionId) ?? null,ids.get(set.displayedRevisionId) ?? null,set.selectionVersion);
        }
        for (const transition of drafts?.transitions ?? []) db.prepare('INSERT INTO draft_transitions VALUES (?,?,?,?)').run(campaign,transition.id,transition.request,canonical(transition.result));
        const scenes=importNarrativeHistory({ db,campaign,allocator,narrative,input,ids,bind });
        for (const command of journal?.commands ?? []) {
            const frozen=command.frozen.command;
            db.prepare('INSERT INTO command_outcomes VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)').run(campaign,'narrative-evidence',frozen.idempotency.mode,command.logicalKey,frozen.commandId,'legacy-story-accept-v1',command.semanticRequest,command.semanticDigest,canonical(command.outcome),command.outcome?.head ?? journal.head,'legacy-runtime',frozen.expectedFormatEpoch,'historical');
            db.prepare('INSERT INTO command_aliases VALUES (?,?,?,?,?)').run(campaign,command.logicalKey,'narrative-evidence',frozen.idempotency.mode,command.logicalKey);
        }
        if(typeof context.inventory==='string' && context.inventory.length>0 && context.inventory===legacyInventoryLines(context.inventoryItems ?? [])) db.prepare('INSERT INTO adoption_decisions VALUES (?,?,?)').run(campaign,'inventory-lines-projection',canonical({ policy:'exact-first-party-inventory-lines-v1',manifest:manifest.digest,items:(context.inventoryItems ?? []).map(row=>row.id) }));
        const remains=new CoreSplitRepository(db,campaign).extract(input,scenes,allocator,bind);
        for (const commit of db.prepare('SELECT sequence FROM commits WHERE campaign=? ORDER BY sequence').all(campaign)) {
            const provenance=allocator.allocate('evidence',campaign),changeSet=allocator.allocate('change-set',campaign);
            db.prepare('INSERT INTO provenance VALUES (?,?,?,?,?,?)').run(campaign,provenance,commit.sequence,'import','host.canonical-import',canonical({ manifest:manifest.digest,sourceCommit:commit.sequence }));
            db.prepare('INSERT INTO change_sets VALUES (?,?,?,?,?)').run(campaign,changeSet,commit.sequence,null,provenance);
            db.prepare('INSERT INTO dirty_artifacts(campaign,kind,artifact_key,source_commit,source_version) VALUES (?,?,?,?,?) ON CONFLICT(campaign,kind,artifact_key) DO UPDATE SET source_commit=excluded.source_commit,source_version=excluded.source_version').run(campaign,'compatibility-export','campaign',commit.sequence,`head-v1:${commit.sequence}`);
        }
        db.prepare('INSERT INTO adoption_decisions VALUES (?,?,?)').run(campaign,'legacy-head-binding',canonical({ sourceHead:journal?.head ?? null,sourceManifest:manifest.digest,canonicalHead:narrative.head().token }));
        adoptionDigest=digest({ format:'canonical-adoption-ledger-v1',campaign,manifest:manifest.digest,incarnation,mappings:db.prepare('SELECT * FROM identity_adoptions WHERE campaign=? ORDER BY source,locator,kind').all(campaign),decisions:db.prepare('SELECT * FROM adoption_decisions WHERE campaign=? ORDER BY id').all(campaign) });
        db.prepare('UPDATE campaigns SET adoption_digest=? WHERE id=?').run(adoptionDigest,campaign);
        liveIntegrity(db);
        return { format:'canonical-import-v1',campaign,adoptionDigest,manifest:manifest.digest,incarnation,generation,nonce,remainders:remains };
    });
}
