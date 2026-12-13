import { legacyInventoryLines } from '../../services/canonicalAdoption/fields.js';
import { liveIntegrity } from '../../db/liveCampaignDb.js';
import { canonical,digest,storyHash } from './value.js';
import { sealedSources } from '../../services/canonicalAdoption/source.js';
import { sourceAliases } from '../../services/canonicalAdoption/fields.js';
import { DraftRepository } from './DraftRepository.js';
import { CoreSplitRepository } from './CoreSplitRepository.js';
import { auditAdoptedHistory } from './AdoptionHistoryAudit.js';
import { auditShadowEvidence } from './ShadowEvidenceAudit.js';
import { createShadowComparisonContext } from './ShadowComparisonContext.js';

export function verifyCanonicalSnapshot({ db,snapshot,remainders,baselineSnapshot }) {
    const input=sealedSources(snapshot),{ manifest,documents,raw }=input,findings=[];
    const add=(code,locator)=>findings.push({ code,locator,severity:'cutover-blocking' });
    const equal=(code,locator,a,b)=>{ if (canonical(a)!==canonical(b)) add(code,locator); };
    liveIntegrity(db);
    const campaign=db.prepare('SELECT id,adoption_digest FROM campaigns').get(),cid=campaign?.id;
    const ledgerMappings=db.prepare('SELECT * FROM identity_adoptions WHERE campaign=? ORDER BY source,locator,kind').all(cid);
    const shadow=baselineSnapshot?createShadowComparisonContext({ db,campaign:cid,input,baselineSnapshot,ledgerMappings,add }):null;
    const mapping=shadow?.mappings ?? ledgerMappings,importManifest=shadow?.manifest ?? manifest.digest;
    const sceneMappings=mapping.filter(row=>row.kind==='turn' && /^\d+$/.test(row.compatibility_ref ?? ''));
    equal('scene-alias-coverage-mismatch','$',db.prepare('SELECT turn_id,scene_number,display_alias FROM turn_scene_aliases WHERE campaign=? ORDER BY scene_number').all(cid),sceneMappings.map(row=>({ turn_id:row.canonical_id,scene_number:Number(row.compatibility_ref),display_alias:row.compatibility_ref })).sort((a,b)=>a.scene_number-b.scene_number));
    equal('scene-high-water-mismatch','$',db.prepare('SELECT scene_high_water FROM campaign_storage WHERE campaign=?').get(cid)?.scene_high_water,Math.max(0,documents.get('acceptance')?.highWater ?? 0,...sceneMappings.map(row=>Number(row.compatibility_ref))));
    const storage=db.prepare('SELECT incarnation FROM campaign_storage WHERE campaign=?').get(cid);
    equal('adoption-ledger-digest-mismatch','$',campaign.adoption_digest,digest({ format:'canonical-adoption-ledger-v1',campaign:cid,manifest:importManifest,incarnation:storage.incarnation,mappings:ledgerMappings,decisions:db.prepare('SELECT * FROM adoption_decisions WHERE campaign=? ORDER BY id').all(cid) }));
    const by=(family,locator,kind)=>{
        if(shadow) return shadow.by(family,locator,kind);
        const source=manifest.sources.find(source=>source.family===family),rows=mapping.filter(row=>row.source===source?.path && row.locator===locator && row.kind===kind);
        if (rows.length!==1) { add('mapping-missing-or-ambiguous',family+locator); return null; }
        if (rows[0].manifest!==manifest.digest || rows[0].source_version!==source.hash) add('mapping-source-mismatch',family+locator);
        return rows[0].canonical_id;
    };
    const state=documents.get('state'),context=state.context,pc=context.playerCharacter,refs=new Map();
    equal('on-stage-collection-knowledge-mismatch','$',db.prepare('SELECT on_stage_known FROM campaign_storage WHERE campaign=?').get(cid).on_stage_known,Number(state.onStageNpcIds!==undefined));
    const expectedEntities=[],expectedHealth=[],expectedConditions=[],expectedPresence=[];
    const verifyEntity=(family,locator,row,kind,controller)=>{
        const id=by(family,locator,'entity'); refs.set(row.id,id);
        expectedEntities.push(id);
        const actual=db.prepare('SELECT e.kind,e.name,c.controller,c.primary_pc FROM entities e JOIN entity_control c ON c.campaign=e.campaign AND c.entity=e.id WHERE e.campaign=? AND e.id=?').get(cid,id);
        equal('entity-mismatch',family+locator,actual ?? null,{ kind,name:(kind==='enemy'?row.displayName:row.name) ?? '',controller,primary_pc:Number(kind==='pc') });
        const aliases=db.prepare('SELECT alias FROM entity_aliases WHERE campaign=? AND entity=? ORDER BY alias').all(cid,id).map(row=>row.alias);
        equal('alias-mismatch',family+locator,aliases,[...sourceAliases(row.aliases)].sort());
        const layout=db.prepare('SELECT binding FROM legacy_core_layout WHERE campaign=? AND family=? AND locator=?').get(cid,family,family==='state'?'pc':locator.replace(/^\$\//,'rows/'));
        equal('entity-layout-binding-mismatch',family+locator,layout?JSON.parse(layout.binding).entity:null,id);
        const conditions=db.prepare('SELECT code,value FROM conditions WHERE campaign=? AND entity=? AND ended_commit IS NULL ORDER BY code').all(cid,id);
        const expected=!['pc','npc'].includes(kind) || row.condition===undefined?[]:[{ code:'legacy-condition',value:row.condition }];
        if (kind==='enemy' && Array.isArray(row.conditions)) expected.push(...row.conditions.map(code=>({ code,value:code })));
        expectedConditions.push(...expected.map(condition=>({ entity:id,...condition })));
        equal('condition-mismatch',family+locator,conditions,expected.sort((a,b)=>a.code.localeCompare(b.code)));
        return id;
    };
    const pcId=pc?verifyEntity('state','$/context/playerCharacter',pc,'pc','human'):null;
    for (const family of ['npcs','locations']) (documents.get(family) ?? []).forEach((row,index)=>verifyEntity(family,`$/${index}`,row,family==='npcs'?'npc':'place',family==='npcs'?'engine':'none'));
    if (pcId) {
        const resource=db.prepare("SELECT current,maximum FROM health_resources WHERE campaign=? AND entity=? AND resource='hp'").get(cid,pcId) ?? null;
        equal('pc-health-mismatch','$/context/characterProfileData/hp',resource,context.characterProfileData?.hp?{ current:context.characterProfileData.hp.current,maximum:context.characterProfileData.hp.max }:null);
        if (context.characterProfileData?.hp) expectedHealth.push({ entity:pcId,resource:'hp',current:context.characterProfileData.hp.current,maximum:context.characterProfileData.hp.max });
        const presence=db.prepare('SELECT place,feature,on_stage FROM presence WHERE campaign=? AND entity=?').get(cid,pcId) ?? null;
        equal('pc-presence-mismatch','$/context/currentPlaceId',presence,Object.hasOwn(context,'currentPlaceId') || Object.hasOwn(context,'currentFeature')?{ place:context.currentPlaceId==null?null:refs.get(context.currentPlaceId),feature:context.currentFeature ?? null,on_stage:null }:null);
        if (Object.hasOwn(context,'currentPlaceId') || Object.hasOwn(context,'currentFeature')) expectedPresence.push({ entity:pcId,place:context.currentPlaceId==null?null:refs.get(context.currentPlaceId) ?? null,feature:context.currentFeature ?? null,on_stage:null,on_stage_order:null });
    }
    for (const ref of state.onStageNpcIds ?? []) equal('on-stage-mismatch',ref,db.prepare('SELECT on_stage FROM presence WHERE campaign=? AND entity=?').get(cid,refs.get(ref))?.on_stage ?? null,1);
    if (Object.hasOwn(state,'onStageNpcIds')) for (const npc of documents.get('npcs') ?? []) { const order=state.onStageNpcIds.indexOf(npc.id); expectedPresence.push({ entity:refs.get(npc.id),place:null,feature:null,on_stage:Number(order>=0),on_stage_order:order>=0?order:null }); }
    const itemRows=context.inventoryItems ?? [];
    itemRows.forEach((item,index)=>{
        const id=by('state',`$/context/inventoryItems/${index}`,'item'),row=db.prepare('SELECT i.label,i.category,i.quantity,i.equipped,i.status,i.compartment,o.holder,o.holder_kind FROM items i JOIN item_ownership o ON o.campaign=i.campaign AND o.item=i.id AND o.end_commit IS NULL WHERE i.campaign=? AND i.id=?').get(cid,id);
        const holder=pcId ?? by('state','$/context/inventoryItems:collection-holder','entity');
        equal('item-mismatch',String(index),row ?? null,{ label:item.name,category:item.category ?? null,quantity:item.qty,equipped:item.equipped==null?null:Number(item.equipped),status:item.status ?? null,compartment:item.locationTag ?? null,holder,holder_kind:pcId?'entity':'campaign-container' });
    });
    equal('item-count-mismatch','$',db.prepare('SELECT count(*) n FROM items WHERE campaign=?'+(shadow?' AND tombstone=0':'')).get(cid).n,itemRows.length);
    if(shadow?.core.collectionHolder) expectedEntities.push(shadow.core.collectionHolder);
    else if (!pcId && itemRows.length) expectedEntities.push(by('state','$/context/inventoryItems:collection-holder','entity'));
    const superseded=new Set(),retired=documents.get('enemy-instances'),ledger=documents.get('migrations'),enemyReceipt=ledger?.adopted?.['mod.enemies.instances'];
    if (retired!==undefined && (Array.isArray(retired) && retired.length===0 || ledger?.version===1 && enemyReceipt?.from==='.enemy-instances.json' && Number.isFinite(enemyReceipt.at))) superseded.add('enemy-instances');
    if (enemyReceipt) {
        const target=manifest.sources.find(source=>source.descriptor?.mod==='enemies' && source.descriptor.table==='instances');
        equal('enemy-storage-disposition-mismatch','$',db.prepare('SELECT evidence FROM adoption_decisions WHERE campaign=? AND id=?').get(cid,'enemy-storage-disposition')?.evidence ?? null,canonical({ receipt:enemyReceipt,descriptorHash:target?.descriptor.descriptorHash ?? null,target:target?.path ?? null }));
    }
    for (const [family,value] of documents) if (/^mod(?:-|\.)enemies(?:-|\.)instances$/.test(family)) value.forEach((row,index)=>{
        const id=verifyEntity(family,`$/${index}`,row,'enemy','engine');
        for (const [resource,current,maximum] of [['hp','currentHp','maxHp'],['barrier','currentBarrier','maxBarrier']]) {
            equal('enemy-health-mismatch',family+index+resource,db.prepare('SELECT current,maximum FROM health_resources WHERE campaign=? AND entity=? AND resource=?').get(cid,id,resource) ?? null,row[current]===undefined && row[maximum]===undefined?null:{ current:row[current],maximum:row[maximum] });
            if (row[current]!==undefined || row[maximum]!==undefined) expectedHealth.push({ entity:id,resource,current:row[current],maximum:row[maximum] });
        }
    });
    const sorted=rows=>rows.map(canonical).sort();
    equal('entity-coverage-mismatch','$',db.prepare('SELECT id FROM entities WHERE campaign=?'+(shadow?' AND tombstone=0':'')+' ORDER BY id').all(cid).map(row=>row.id),expectedEntities.sort());
    equal('health-coverage-mismatch','$',sorted(db.prepare('SELECT entity,resource,current,maximum FROM health_resources WHERE campaign=?').all(cid)),sorted([...expectedHealth,...(shadow?.core.retiredHealth ?? [])]));
    equal('condition-coverage-mismatch','$',sorted(db.prepare('SELECT entity,code,value FROM conditions WHERE campaign=? AND ended_commit IS NULL').all(cid)),sorted([...expectedConditions,...(shadow?.core.retiredConditions ?? [])]));
    if(shadow) equal('condition-history-coverage-mismatch','$',sorted(db.prepare('SELECT entity,code,value,active_commit,ended_commit,version,ordinal FROM conditions WHERE campaign=?').all(cid)),sorted(shadow.core.conditionHistory));
    else equal('condition-history-coverage-mismatch','$',db.prepare('SELECT count(*) n FROM conditions WHERE campaign=?').get(cid).n,expectedConditions.length);
    equal('presence-coverage-mismatch','$',sorted(db.prepare('SELECT entity,place,feature,on_stage,on_stage_order FROM presence WHERE campaign=?').all(cid)),sorted([...expectedPresence,...(shadow?.core.retiredPresence ?? [])]));
    const archive=(raw.get('archive') ?? Buffer.alloc(0)).toString('utf8'),expected=[];
    const starts=[...archive.matchAll(/^## SCENE (\d+)\r?\n/gm)];
    starts.forEach((start,index)=>{
        const block=archive.slice(start.index,starts[index+1]?.index ?? archive.length),u=block.indexOf('**[USER]**'),g=block.indexOf('**[GM]**');
        const user=block.slice(u+10,g).replace(/^\r?\n/,'').replace(/\r?\n\r?\n$/,'');
        const text=block.slice(g+8).replace(/^\r?\n/,'').replace(/\r?\n\r?\n---(?:\r?\n)*$/,'');
        expected.push({ user_text:user,text,hash:storyHash(text) });
    });
    const actual=db.prepare('SELECT t.user_text,r.text,r.hash FROM turns t JOIN turn_revisions r ON r.campaign=t.campaign AND r.id=t.current_revision WHERE t.campaign=? AND t.tombstone=0 ORDER BY t.accepted_commit').all(cid);
    equal('narrative-order-text-hash-mismatch','$',actual,expected);
    equal('fts-source-count-mismatch','$',db.prepare('SELECT count(*) n FROM fts_sources WHERE campaign=? AND active=1').get(cid).n,expected.length);
    const head=db.prepare('SELECT sequence FROM canonical_head WHERE campaign=?').get(cid)?.sequence;
    equal('canonical-head-mismatch','$',head,db.prepare('SELECT max(sequence) n FROM commits WHERE campaign=?').get(cid).n);
    equal('canonical-head-version-mismatch','$',db.prepare('SELECT version FROM canonical_head WHERE campaign=?').get(cid)?.version,db.prepare('SELECT count(*) n FROM commits WHERE campaign=?').get(cid).n);
    // Reconcile audit/work evidence independently of the importer and shadow digest.
    // A digest of already-corrupt metadata must never establish readiness.
    const auditCommits=db.prepare('SELECT sequence FROM commits WHERE campaign=?').all(cid);
    equal('provenance-coverage-mismatch','$',db.prepare('SELECT count(*) n FROM provenance WHERE campaign=? AND commit_sequence IS NOT NULL').get(cid).n,auditCommits.length);
    for(const row of db.prepare('SELECT p.*,t.source_digest,t.proof_digest FROM provenance p LEFT JOIN core_transitions t ON t.campaign=p.campaign AND t.verification_id=p.id AND t.action=\'verify\' WHERE p.campaign=? AND p.commit_sequence IS NULL').all(cid)) {
        if(shadow?.operational.provenance.has(row.id)) continue;
        if(!row.proof_digest || row.origin!=='migration' || row.writer!=='host.authority-verification') add('control-provenance-mismatch',row.id);
        else {
            const expected=[canonical({ proofDigest:row.proof_digest,sourceDigest:row.source_digest })];
            if(row.source_digest==='') expected.push(canonical({ proofDigest:row.proof_digest,sourceDigest:null }));
            if(!expected.includes(row.semantic)) add('control-provenance-mismatch',row.id);
        }
    }
    equal('change-set-coverage-mismatch','$',db.prepare('SELECT count(*) n FROM change_sets WHERE campaign=?').get(cid).n,auditCommits.length+(shadow?.operational.changeSets.size ?? 0));
    for(const commit of auditCommits) {
        const provenance=db.prepare('SELECT * FROM provenance WHERE campaign=? AND commit_sequence=?').all(cid,commit.sequence);
        const changes=db.prepare('SELECT provenance FROM change_sets WHERE campaign=? AND commit_sequence=?').all(cid,commit.sequence);
        if(provenance.length!==1 || changes.length!==1 || changes[0]?.provenance!==provenance[0]?.id) add('commit-audit-closure-mismatch',String(commit.sequence));
        const operation=db.prepare("SELECT o.operation_key,o.source_version,o.closed_digest,o.kind,o.witness_digest FROM shadow_operations o JOIN legacy_history_receipts r ON r.campaign=o.campaign AND r.operation_key=o.operation_key WHERE o.campaign=? AND r.commit_sequence=? AND o.projected_commit=r.commit_sequence AND o.status IN('projected','compared')").get(cid,commit.sequence);
        const refresh=shadow?.refreshes.find(row=>row.commit_sequence===commit.sequence);
        const expectedProvenance=refresh?{ origin:'migration',writer:'host.shadow-refresh',semantic:canonical({ refreshKey:refresh.refresh_key,sourceDigest:refresh.source_digest,recordDigest:refresh.record_digest }) }:operation?{ origin:'migration',writer:operation.kind==='acceptance'?'host.shadow-acceptance':'host.shadow-maintenance',semantic:canonical({ operationKey:operation.operation_key,sourceVersion:operation.source_version,closedDigest:operation.closed_digest,...(operation.kind==='acceptance'?{ witnessDigest:operation.witness_digest }:{}) }) }:{ origin:'import',writer:'host.canonical-import',semantic:canonical({ manifest:importManifest,sourceCommit:commit.sequence }) };
        for(const row of provenance) equal('import-provenance-mismatch',String(commit.sequence),{ origin:row.origin,writer:row.writer,semantic:row.semantic },expectedProvenance);
        const records=db.prepare('SELECT r.domain,r.record_id,r.resulting_version,r.record_key FROM change_set_records r JOIN change_sets s ON s.campaign=r.campaign AND s.id=r.change_set WHERE s.campaign=? AND s.commit_sequence=?').all(cid,commit.sequence);
        const expectedRecords=refresh || operation?.kind==='acceptance'?(shadow?.records.get(commit.sequence) ?? []):operation?db.prepare('SELECT turn_id,original_revision,replacement_revision FROM narrative_maintenance WHERE campaign=? AND commit_sequence=?').all(cid,commit.sequence).map(row=>({ domain:'narrative-evidence',record_id:row.turn_id,resulting_version:row.original_revision===row.replacement_revision?`tombstone-v1:${row.turn_id}:${commit.sequence}`:`revision-v1:${row.replacement_revision}`,record_key:row.turn_id })):[];
        equal('change-record-coverage-mismatch',String(commit.sequence),sorted(records),sorted(expectedRecords));
    }
    equal('export-dirty-watermark-mismatch','$',db.prepare("SELECT source_commit,source_version FROM dirty_artifacts WHERE campaign=? AND kind='compatibility-export' AND artifact_key='campaign'").get(cid) ?? null,head==null?null:{ source_commit:head,source_version:`head-v1:${head}` });
    equal('legacy-head-binding-mismatch','$',db.prepare('SELECT evidence FROM adoption_decisions WHERE campaign=? AND id=?').get(cid,'legacy-head-binding')?.evidence ?? null,shadow?canonical({ ...shadow.anchor,sourceHead:shadow.baseline.documents.get('acceptance')?.head ?? null,sourceManifest:importManifest }):canonical({ sourceHead:documents.get('acceptance')?.head ?? null,sourceManifest:manifest.digest,canonicalHead:`head-v1:${head ?? 0}` }));
    for (const command of documents.get('acceptance')?.commands ?? []) {
        const receipt=db.prepare('SELECT receipt FROM legacy_history_receipts WHERE campaign=? AND operation_key=?').get(cid,command.logicalKey);
        equal('accepted-receipt-metadata-mismatch',command.logicalKey,receipt?canonical({ ...JSON.parse(receipt.receipt),...(shadow?{ acknowledged:command.acknowledged }:{}) }):null,canonical({ logicalKey:command.logicalKey,semanticRequest:command.semanticRequest,semanticDigest:command.semanticDigest,acknowledged:command.acknowledged,bundleDigest:command.frozen.bundleDigest ?? null,targetRegistry:command.frozen.targetRegistry,targets:command.steps.map(({ target,afterVersion })=>({ target,afterVersion })) }));
        const actual=db.prepare('SELECT semantic,result,semantic_digest,content_version FROM command_outcomes WHERE campaign=? AND logical_key=?').get(cid,command.logicalKey);
        equal('historical-outcome-mismatch',command.logicalKey,actual ?? null,{ semantic:command.semanticRequest,result:canonical(command.outcome),semantic_digest:command.semanticDigest,content_version:command.outcome.head });
        const candidate=command.frozen.candidate,canonicalTurn=mapping.find(row=>row.compatibility_ref===candidate.turnReference && row.kind==='turn')?.canonical_id;
        const original=db.prepare('SELECT r.text,r.hash FROM turns t JOIN turn_revisions r ON r.campaign=t.campaign AND r.id=t.original_revision WHERE t.campaign=? AND t.id=?').get(cid,canonicalTurn ?? null);
        const revision=documents.get('drafts').sets.flatMap(set=>set.revisions).find(revision=>revision.id===candidate.revisionId);
        equal('original-accepted-revision-mismatch',candidate.revisionId,original ?? null,{ text:revision.text,hash:revision.hash });
    }
    const journal=documents.get('acceptance');
    const historyRecords=db.prepare('SELECT * FROM legacy_history_receipts WHERE campaign=? ORDER BY commit_sequence').all(cid);
    equal('history-receipt-count-mismatch','$',historyRecords.length,(journal?.commands.length ?? 0)+(journal?.maintenance?.length ?? 0));
    for (const entry of journal?.maintenance ?? []) {
        const key=`legacy-maintenance:${entry.generation}`,actual=historyRecords.find(row=>row.operation_key===key);
        const receipt={ format:entry.format,generation:entry.generation,affectedScenes:entry.affectedScenes,operations:entry.operations.map(operation=>({ target:operation.target,beforeVersion:operation.beforeVersion,afterVersion:operation.afterVersion })) };
        equal('maintenance-receipt-mismatch',key,actual?{ before:actual.before_head,after:actual.after_head,receipt:actual.receipt }:null,{ before:entry.beforeHead,after:entry.afterHead,receipt:canonical(receipt) });
        const operation=entry.operations.find(operation=>operation.target==='archive'); if (!operation || operation.afterBase64===null) continue;
        const text=Buffer.from(operation.afterBase64,'base64').toString('utf8'),blocks=text.split(/^(?=## SCENE )/m);
        for (const scene of entry.affectedScenes) {
            const block=blocks.find(block=>block.startsWith(`## SCENE ${scene}\n`) || block.startsWith(`## SCENE ${scene}\r\n`)); if (!block) continue;
            const user=block.match(/\*\*\[USER\]\*\*\r?\n([\s\S]*?)\r?\n\r?\n\*\*\[GM\]\*\*/)?.[1],story=block.match(/\*\*\[GM\]\*\*\r?\n([\s\S]*?)\r?\n\r?\n---(?:\r?\n)*$/)?.[1];
            const turn=mapping.find(row=>row.kind==='turn' && row.compatibility_ref===scene)?.canonical_id;
            if (user===undefined || story===undefined || !turn || !db.prepare('SELECT 1 FROM turn_revisions WHERE campaign=? AND turn_id=? AND user_text=? AND text=? AND hash=?').get(cid,turn,user,story,storyHash(story))) add('missing-maintained-revision',key+':'+scene);
        }
    }
    const draftRepository=new DraftRepository(db,cid);
    for (const set of documents.get('drafts')?.sets ?? []) {
        const id=by('drafts',`sets/${set.id}`,'draft');
        let loaded;
        try { loaded=draftRepository.load(id).set; } catch { add('invalid-canonical-draft',set.id); continue; }
        equal('draft-source-mismatch',set.id,[loaded.sourceMessageId,loaded.assistantMessageId,loaded.archivedUserText,loaded.expectedHead,loaded.state,loaded.selectionVersion],[set.sourceMessageId,set.assistantMessageId,set.archivedUserText,set.expectedHead,set.state,set.selectionVersion]);
        equal('draft-conflict-mismatch',set.id,loaded.conflict ?? null,set.conflict ?? null);
        equal('draft-revision-count-mismatch',set.id,loaded.revisions.length,set.revisions.length);
        equal('draft-attempt-count-mismatch',set.id,loaded.attempts.length,set.attempts.length);
        for (const revision of set.revisions) {
            const rid=by('drafts',`revisions/${revision.id}`,'revision'),actual=loaded.revisions.find(row=>row.id===rid);
            equal('draft-revision-mismatch',revision.id,actual?{ text:actual.text,hash:actual.hash,reason:actual.reason,provenance:actual.provenance,generationPosition:actual.generationPosition ?? null,metadataVersion:actual.metadata?.version ?? null }:null,{ text:revision.text,hash:revision.hash,reason:revision.reason,provenance:revision.provenance,generationPosition:revision.generationPosition ?? null,metadataVersion:revision.metadata?.version ?? null });
            const ref=(value,kind)=>value?mapping.find(row=>row.compatibility_ref===value && row.kind===kind)?.canonical_id ?? null:null;
            equal('draft-revision-lineage-mismatch',revision.id,actual?{ parent:actual.parentRevisionId ?? null,attempt:actual.attemptId ?? null,stakes:actual.metadata?.sceneStakes ?? null,tag:actual.metadata?.tagPresent ?? null }:null,{ parent:ref(revision.parentRevisionId,'revision'),attempt:ref(revision.attemptId,'generation-attempt'),stakes:revision.metadata?.sceneStakes ?? null,tag:revision.metadata?.tagPresent ?? null });
        }
        equal('draft-selection-mismatch',set.id,loaded.selectedRevisionId ?? null,set.selectedRevisionId?by('drafts',`revisions/${set.selectedRevisionId}`,'revision'):null);
        equal('draft-display-mismatch',set.id,loaded.displayedRevisionId ?? null,set.displayedRevisionId?by('drafts',`revisions/${set.displayedRevisionId}`,'revision'):null);
        equal('draft-order-mismatch',set.id,loaded.revisionOrder,set.revisionOrder.map(id=>by('drafts',`revisions/${id}`,'revision')));
        for (const attempt of set.attempts) {
            const actual=loaded.attempts.find(row=>row.id===by('drafts',`attempts/${attempt.id}`,'generation-attempt'));
            const ref=(value,kind)=>value?mapping.find(row=>row.compatibility_ref===value && row.kind===kind)?.canonical_id ?? null:null;
            equal('draft-attempt-mismatch',attempt.id,actual?{ kind:actual.kind,status:actual.status,sourceRevision:actual.sourceRevisionId ?? null,sourceAttempt:actual.sourceAttemptId ?? null,call:actual.callReference,profile:actual.profileId,modelAlias:actual.modelAlias ?? null,position:actual.generationPosition ?? null }:null,{ kind:attempt.kind,status:attempt.status,sourceRevision:ref(attempt.sourceRevisionId,'revision'),sourceAttempt:ref(attempt.sourceAttemptId,'generation-attempt'),call:ref(attempt.callReference,'model-call'),profile:attempt.profileId,modelAlias:attempt.modelAlias ?? null,position:attempt.generationPosition ?? null });
        }
    }
    equal('draft-set-count-mismatch','$',db.prepare('SELECT count(*) n FROM draft_sets WHERE campaign=?').get(cid).n,documents.get('drafts')?.sets.length ?? 0);
    equal('draft-revision-coverage-mismatch','$',db.prepare('SELECT count(*) n FROM draft_revisions WHERE campaign=?').get(cid).n,documents.get('drafts')?.sets.reduce((count,set)=>count+set.revisions.length,0) ?? 0);
    equal('draft-attempt-coverage-mismatch','$',db.prepare('SELECT count(*) n FROM draft_attempts WHERE campaign=?').get(cid).n,documents.get('drafts')?.sets.reduce((count,set)=>count+set.attempts.length,0) ?? 0);
    equal('outcome-coverage-mismatch','$',db.prepare('SELECT count(*) n FROM command_outcomes WHERE campaign=?').get(cid).n,(journal?.commands.length ?? 0)+(shadow?.operational.outcomeCount ?? 0));
    const fts=db.prepare('SELECT r.id AS revision,r.hash,r.created_commit AS commit_sequence,CASE WHEN t.tombstone=0 AND t.current_revision=r.id THEN 1 ELSE 0 END AS active FROM turn_revisions r JOIN turns t ON t.campaign=r.campaign AND t.id=r.turn_id WHERE r.campaign=?').all(cid);
    equal('fts-coverage-mismatch','$',sorted(db.prepare('SELECT revision,hash,commit_sequence,active FROM fts_sources WHERE campaign=?').all(cid)),sorted(fts));
    equal('fts-text-coverage-mismatch','$',sorted(db.prepare('SELECT revision,text FROM canonical_fts WHERE campaign=?').all(cid)),sorted(db.prepare('SELECT id AS revision,text FROM turn_revisions WHERE campaign=?').all(cid)));
    const sourceRows=db.prepare('SELECT source,hash,bytes FROM adoption_sources WHERE campaign=? ORDER BY source').all(cid);
    equal('source-manifest-mismatch','$',sourceRows,(shadow?.baseline.manifest ?? manifest).sources.filter(row=>row.presence==='present').map(row=>({ source:row.path,hash:row.hash,bytes:row.bytes })).sort((a,b)=>a.source.localeCompare(b.source)));
    for (const transition of documents.get('drafts')?.transitions ?? []) equal('draft-receipt-mismatch',transition.id,db.prepare('SELECT semantic,result FROM draft_transitions WHERE campaign=? AND operation_key=?').get(cid,transition.id) ?? null,{ semantic:transition.request,result:canonical(transition.result) });
    if (remainders) {
        const archiveText=(raw.get('archive') ?? Buffer.alloc(0)).toString('utf8'),headers=[...archiveText.matchAll(/^## SCENE (\d+)\r?\n([\s\S]*?)\*\*\[USER\]\*\*/gm)].map(match=>({ compatibilityRef:match[1],header:match[2] }));
        equal('archive-presentation-mismatch','$',remainders['archive.presentation'] ?? [],headers);
        const joined=remainders.state;
        for (const family of ['drafts','acceptance']) if (Object.hasOwn(remainders,family)) add('remainder-retains-frozen-lifecycle',family);
        for (const row of remainders['archive.index'] ?? []) if (['sceneId','acceptanceCommandId','revisionId','contentHash'].some(key=>Object.hasOwn(row,key))) add('remainder-retains-core-field','archive.index');
        if (joined?.onStageNpcIds!==undefined || joined?.inventoryItems!==undefined || ['currentPlaceId','currentFeature','inventoryItems','inventory'].some(key=>Object.hasOwn(joined?.context ?? {},key)) || ['current','max'].some(key=>Object.hasOwn(joined?.context?.characterProfileData?.hp ?? {},key))) add('remainder-retains-core-field','state');
        for (const family of ['npcs','locations']) for (const row of remainders[family] ?? []) if ((family==='npcs'?['id','name','aliases','isPC','condition']:['id','name','aliases']).some(key=>Object.hasOwn(row,key))) add('remainder-retains-core-field',family);
        if (joined?.context?.playerCharacter && ['id','name','aliases','isPC','condition'].some(key=>Object.hasOwn(joined.context.playerCharacter,key))) add('remainder-retains-core-field','state/playerCharacter');
        if (pc && Object.hasOwn(joined?.context?.characterProfileData ?? {},'name') && Object.hasOwn(context.characterProfileData ?? {},'name')) add('remainder-retains-core-field','state/profile/name');
        for (const [family,rows] of Object.entries(remainders)) if (/^(?:mod(?:-|\.)enemies(?:-|\.)instances|enemy-instances)$/.test(family)) for (const row of rows) if (['id','displayName','aliases','currentHp','maxHp','currentBarrier','maxBarrier','conditions'].some(key=>Object.hasOwn(row,key))) add('remainder-retains-core-field',family);
        for (const row of joined?.context?.inventoryRemainders ?? []) if (['id','name','qty','category','equipped','status','locationTag'].some(key=>Object.hasOwn(row,key))) add('remainder-retains-core-field','state/inventory');
        const owned=new Set([...db.prepare('SELECT legacy_id FROM accepted_message_links WHERE campaign=?').all(cid),...db.prepare('SELECT legacy_id FROM working_message_links WHERE campaign=?').all(cid)].map(row=>row.legacy_id));
        for (const row of joined?.messages ?? []) if (owned.has(row.compatibilityRef) && ['id','role','content','displayContent','sceneId','acceptanceBinding','draftSetId','draftHash','selectedRevisionId','displayedRevisionId','draftStatus','pendingCommit','commitFailed','swipeSet','swipeActiveIndex'].some(key=>Object.hasOwn(row,key))) add('remainder-retains-core-field','state/messages');
        try {
            const reconstructed=new CoreSplitRepository(db,cid).join(remainders);
            for (const [family,value] of documents) if (!['drafts','acceptance'].includes(family) && !superseded.has(family)) equal('source-roundtrip-mismatch',family,reconstructed[family] ?? null,value);
            for (const family of superseded) if (Object.hasOwn(remainders,family)) add('superseded-source-retains-writable-copy',family);
        } catch (error) { add(error.code ?? 'source-roundtrip-recovery-conflict','$'); }
    }
    const originalContext=(shadow?.baseline.documents ?? documents).get('state').context;
    const inventoryDecision=db.prepare("SELECT evidence FROM adoption_decisions WHERE campaign=? AND id='inventory-lines-projection'").get(cid)?.evidence ?? null;
    const expectedInventoryDecision=typeof originalContext.inventory==='string' && originalContext.inventory.length>0 && originalContext.inventory===legacyInventoryLines(originalContext.inventoryItems ?? [])?canonical({ policy:'exact-first-party-inventory-lines-v1',manifest:importManifest,items:(originalContext.inventoryItems ?? []).map(row=>row.id) }):null;
    equal('inventory-projection-decision-mismatch','$',inventoryDecision,expectedInventoryDecision);
    auditAdoptedHistory({ db,campaign:cid,input,mappings:mapping,add });
    auditShadowEvidence({ db,campaign:cid,add });
    return { format:'canonical-verification-v1',manifest:manifest.digest,adoptionDigest:campaign?.adoption_digest,semanticDigest:digest({ actual,mapping,head }),findings,blockers:findings.length,status:findings.length?'blocked':'verified' };
}
