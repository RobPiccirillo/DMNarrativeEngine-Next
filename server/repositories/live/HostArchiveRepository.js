import { liveTransaction } from '../../db/liveCampaignDb.js';
import { CampaignRepository } from './CampaignRepository.js';
import { AuthorityRepository } from './AuthorityRepository.js';
import { createMutationService } from './MutationRepository.js';
import { assertSafeCanonicalInput } from '../../services/canonicalAdoption/source.js';
import { canonical,hash,fail } from './value.js';
import { archiveEditIndex } from '../../services/archiveEditIndex.js';
import { repairChaptersAfterSceneDelete,nextChapterNumber,formatChapterId } from '../../services/chapterFitting.js';
import { createDefaultChapter } from '../../lib/legacyChapterDefaults.js';

/** Named host maintenance; original accepted revisions and receipts remain immutable. */
export class HostArchiveRepository {
    constructor(db,campaign,{ guardWrite=()=>{} }={}) { this.db=db; this.campaign=campaign; this.guardWrite=guardWrite; }
    historical(request) {
        const row=this.db.prepare("SELECT semantic,semantic_digest,result FROM command_outcomes WHERE campaign=? AND domain='identity-control' AND mode='caller-key' AND logical_key=?").get(this.campaign,'archive-edit:'+request.requestId);
        if(!row) return null;
        if(hash(row.semantic)!==row.semantic_digest) fail('outcome-integrity-conflict');
        if(canonical(JSON.parse(row.semantic).command.payload.hostRequest)!==canonical(request)) fail('idempotency-key-reused');
        return { status:'duplicate',value:JSON.parse(row.result) };
    }
    historicalRemoval(request) {
        const row=this.db.prepare("SELECT semantic,semantic_digest,result FROM command_outcomes WHERE campaign=? AND domain='identity-control' AND mode='caller-key' AND logical_key=?").get(this.campaign,'archive-remove:'+request.requestId);
        if(!row) return null;
        if(hash(row.semantic)!==row.semantic_digest) fail('outcome-integrity-conflict');
        if(canonical(JSON.parse(row.semantic).command.payload.hostRequest)!==canonical(request)) fail('idempotency-key-reused');
        return { status:'duplicate',value:JSON.parse(row.result) };
    }
    historicalRename(request) {
        const row=this.db.prepare("SELECT semantic,semantic_digest,result FROM command_outcomes WHERE campaign=? AND domain='identity-control' AND mode='caller-key' AND logical_key=?").get(this.campaign,'archive-rename:'+request.requestId);
        if(!row) return null;
        if(hash(row.semantic)!==row.semantic_digest) fail('outcome-integrity-conflict');
        if(canonical(JSON.parse(row.semantic).command.payload.hostRequest)!==canonical(request)) fail('idempotency-key-reused');
        return { status:'duplicate',value:JSON.parse(row.result) };
    }
    rename(request,{ storage,expectedVersion,assertResidualCurrent,remainders,makeLegacyStep }) {
        if(!request || Object.keys(request).some(key=>!['requestId','from','to'].includes(key)) || typeof request.requestId!=='string' || !/^[a-f0-9-]{36}$/.test(request.requestId) || typeof request.from!=='string' || !request.from.trim() || typeof request.to!=='string' || !request.to.trim()) fail('invalid-archive-rename');
        assertSafeCanonicalInput(request);
        return liveTransaction(this.db,()=>{
            const historical=this.historicalRename(request); if(historical) return historical;
            this.guardWrite(); assertResidualCurrent();
            const pattern=new RegExp(`\\b${request.from.trim().replace(/[.*+?^${}()|[\]\\]/g,'\\$&')}\\b`,'gi'),sub=value=>String(value).replace(pattern,request.to);
            const turns=this.db.prepare('SELECT t.id,t.current_revision,t.user_text,r.text FROM turns t JOIN turn_revisions r ON r.campaign=t.campaign AND r.id=t.current_revision WHERE t.campaign=? AND t.tombstone=0 ORDER BY t.accepted_commit').all(this.campaign),operations=[];
            for(const row of turns) {
                const text=sub(row.text),userText=sub(row.user_text);
                if(text!==row.text || userText!==row.user_text) operations.push({ kind:'story.maintain',turn:row.id,expectedRevision:row.current_revision,text,userText });
            }
            const after=structuredClone(remainders); let indexUpdated=false;
            for(const entry of after['archive.index'] ?? []) for(const field of ['userSnippet','keywords','npcsMentioned']) if(Object.hasOwn(entry,field)) {
                const before=canonical(entry[field]);
                if(field==='userSnippet' && entry[field]) entry[field]=sub(entry[field]);
                else if(Array.isArray(entry[field])) entry[field]=entry[field].map(sub);
                if(canonical(entry[field])!==before) indexUpdated=true;
            }
            let headersChanged=false;
            for(const entry of after['archive.presentation'] ?? []) { const next=sub(entry.header); if(next!==entry.header) { entry.header=next; headersChanged=true; } }
            const allocator=new CampaignRepository(this.db),authority=new AuthorityRepository(this.db,this.campaign).view('identity-control');
            const command={ campaignId:this.campaign,commandId:allocator.allocate('command',this.campaign),domainId:'identity-control',kind:'state.save',provenance:{ origin:'current-user-action',writerId:'host.archive-maintenance' },expectedOwner:authority.owner,expectedFormatEpoch:authority.formatEpoch,expectedVersion:{ mode:'exact',version:expectedVersion },idempotency:{ mode:'caller-key',key:'archive-rename:'+request.requestId },payload:{ operations,legacySteps:[makeLegacyStep(after)],hostRequest:request,hostResult:{ ok:true,scenesTouched:operations.length || headersChanged?turns.length:0,indexUpdated } } };
            const trusted=new WeakSet([command]);
            return createMutationService({ db:this.db,authorize:actual=>trusted.has(actual),guardWrite:()=>{ this.guardWrite(); assertResidualCurrent(); } }).apply(command,storage);
        });
    }
    remove(request,{ storage,expectedVersion,assertResidualCurrent,remainders,makeLegacyStep }) {
        if(!request || Object.keys(request).some(key=>!['requestId','sceneId','mode'].includes(key)) || typeof request.requestId!=='string' || !/^[a-f0-9-]{36}$/.test(request.requestId) || !['single','from','all'].includes(request.mode ?? 'single') || request.mode!=='all' && (typeof request.sceneId!=='string' || !/^\d+$/.test(request.sceneId))) fail('invalid-archive-remove');
        if(request.mode!=='all' && (!Number.isSafeInteger(Number(request.sceneId)) || Number(request.sceneId)<1)) fail('invalid-scene-number');
        return liveTransaction(this.db,()=>{
            const historical=this.historicalRemoval(request); if(historical) return historical;
            this.guardWrite(); assertResidualCurrent();
            const mode=request.mode ?? 'single',number=mode==='all'?0:Number(request.sceneId),sceneId=String(number).padStart(3,'0'),removes=id=>mode==='all' || (mode==='from'?Number(id)>=number:Number(id)===number);
            const rows=this.db.prepare('SELECT t.id,t.current_revision,a.scene_number FROM turns t LEFT JOIN turn_scene_aliases a ON a.campaign=t.campaign AND a.turn_id=t.id WHERE t.campaign=? AND t.tombstone=0 ORDER BY t.accepted_commit').all(this.campaign),removed=rows.filter(row=>mode==='all' || row.scene_number!==null && removes(row.scene_number));
            const after=structuredClone(remainders),operations=removed.map(row=>({ kind:'story.remove',turn:row.id,expectedRevision:row.current_revision }));
            if(after['archive.index']) after['archive.index']=after['archive.index'].filter(value=>!removes(value.compatibilityRef));
            if(after.timeline) after.timeline=after.timeline.filter(value=>!removes(parseInt(value.sceneId,10)));
            let chapterRepaired=false;
            if(after['archive.chapters']) {
                if(mode==='single') {
                    const remaining=rows.filter(row=>!removed.includes(row) && row.scene_number!==null).map(row=>row.scene_number);
                    const repaired=repairChaptersAfterSceneDelete(after['archive.chapters'],remaining,sceneId);
                    after['archive.chapters']=repaired.chapters; chapterRepaired=repaired.changed;
                } else if(mode==='all') { after['archive.chapters']=[]; chapterRepaired=true; }
                else {
                    const original=after['archive.chapters'].length;
                    after['archive.chapters']=after['archive.chapters'].filter(ch=>parseInt(ch.sceneRange[0],10)<number);
                    for(const chapter of after['archive.chapters']) if(parseInt(chapter.sceneRange[1],10)>=number) {
                        chapter.sceneRange[1]=String(number-1).padStart(3,'0'); chapter.invalidated=true; delete chapter.sealedAt; chapter.sceneCount=number-parseInt(chapter.sceneRange[0],10); chapterRepaired=true;
                    }
                    if(after['archive.chapters'].length!==original) chapterRepaired=true;
                    if(!after['archive.chapters'].some(ch=>!ch.sealedAt)) {
                        const next=nextChapterNumber(after['archive.chapters']); after['archive.chapters'].push(createDefaultChapter(formatChapterId(next),`Chapter ${next}`,sceneId)); chapterRepaired=true;
                    }
                }
            }
            const hostResult=mode==='all'?{ ok:true,chaptersCleared:true }:mode==='from'?{ ok:true,removedFrom:sceneId,chaptersRepaired:chapterRepaired,condenserResetRecommended:true }:{ ok:true,removedSceneId:sceneId,sceneExisted:removed.length>0,chapterRepaired };
            const allocator=new CampaignRepository(this.db),authority=new AuthorityRepository(this.db,this.campaign).view('identity-control');
            const command={ campaignId:this.campaign,commandId:allocator.allocate('command',this.campaign),domainId:'identity-control',kind:'state.save',provenance:{ origin:'current-user-action',writerId:'host.archive-maintenance' },expectedOwner:authority.owner,expectedFormatEpoch:authority.formatEpoch,expectedVersion:{ mode:'exact',version:expectedVersion },idempotency:{ mode:'caller-key',key:'archive-remove:'+request.requestId },payload:{ operations,legacySteps:[makeLegacyStep(after)],hostRequest:request,hostResult } };
            const trusted=new WeakSet([command]);
            return createMutationService({ db:this.db,authorize:actual=>trusted.has(actual),guardWrite:()=>{ this.guardWrite(); assertResidualCurrent(); } }).apply(command,storage);
        });
    }
    edit(request,{ storage,expectedVersion,assertResidualCurrent,remainders,makeLegacyStep }) {
        if(!request || Object.keys(request).some(key=>!['requestId','sceneId','assistantContent'].includes(key)) || typeof request.requestId!=='string' || !/^[a-f0-9-]{36}$/.test(request.requestId) || typeof request.sceneId!=='string' || !/^\d+$/.test(request.sceneId) || typeof request.assistantContent!=='string' || !request.assistantContent.trim()) fail('invalid-archive-edit');
        if(!Number.isSafeInteger(Number(request.sceneId)) || Number(request.sceneId)<1) fail('invalid-scene-number');
        assertSafeCanonicalInput(request);
        return liveTransaction(this.db,()=>{
            const historical=this.historical(request); if(historical) return historical;
            this.guardWrite(); assertResidualCurrent();
            const row=this.db.prepare('SELECT t.id,t.current_revision,t.user_text,a.display_alias FROM turn_scene_aliases a JOIN turns t ON t.campaign=a.campaign AND t.id=a.turn_id WHERE a.campaign=? AND a.scene_number=? AND t.tombstone=0').get(this.campaign,Number(request.sceneId));
            if(!row) fail('scene-not-found');
            const after=structuredClone(remainders),notes=after['archive.index'] ?? [],existing=notes.find(value=>value.compatibilityRef===row.display_alias);
            const { sceneId,...updated }=archiveEditIndex({ sceneId:row.display_alias,userContent:row.user_text,assistantContent:request.assistantContent,existing });
            after['archive.index']=notes.map(value=>value===existing?{ compatibilityRef:sceneId,...updated }:value);
            const allocator=new CampaignRepository(this.db),authority=new AuthorityRepository(this.db,this.campaign).view('identity-control');
            const command={ campaignId:this.campaign,commandId:allocator.allocate('command',this.campaign),domainId:'identity-control',kind:'state.save',provenance:{ origin:'current-user-action',writerId:'host.archive-maintenance' },expectedOwner:authority.owner,expectedFormatEpoch:authority.formatEpoch,expectedVersion:{ mode:'exact',version:expectedVersion },idempotency:{ mode:'caller-key',key:'archive-edit:'+request.requestId },payload:{ operations:[{ kind:'story.maintain',turn:row.id,expectedRevision:row.current_revision,text:request.assistantContent }],legacySteps:[makeLegacyStep(after)],hostRequest:request } };
            const trusted=new WeakSet([command]);
            command.payload.hostResult={ ok:true,sceneId:row.display_alias,userContent:row.user_text };
            return createMutationService({ db:this.db,authorize:actual=>trusted.has(actual),guardWrite:()=>{ this.guardWrite(); assertResidualCurrent(); } }).apply(command,storage);
        });
    }
}
