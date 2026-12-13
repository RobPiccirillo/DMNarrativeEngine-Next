import fs from 'node:fs';
import path from 'node:path';
import { readExact,parseStrictJson,byteVersion } from '../../lib/durablePublication.js';
import { createDraftLifecycleService } from '../../services/draftLifecycleService.js';
import { createLegacyAcceptanceJournal } from '../../services/legacyAcceptanceJournal.js';
import { AdoptedLegacyJournalRepository } from './AdoptedLegacyJournalRepository.js';
import { AdoptedLegacyDraftRepository } from './AdoptedLegacyDraftRepository.js';
import { AdoptedLegacyFileRepository } from './AdoptedLegacyFileRepository.js';
import { CampaignRepository } from './CampaignRepository.js';
import { verifyManagedStateSave } from '../../services/managedStateSave.js';
import { legacyScenesByIds } from '../../services/legacyArchiveReads.js';
import { assertSafeCanonicalInput } from '../../services/canonicalAdoption/source.js';
import { canonical,digest,fail } from './value.js';
import { legacyOperationOutcome,hostOperationOutcome } from './LegacyOperationOutcomeRepository.js';

/** Private named adapters over the preserved file owner and retained SQL replay authority. */
export class AdoptedLegacyRuntimeRepository {
    constructor(db,campaign,{ directory,storageId,guardWrite=()=>{},assertCurrent=()=>{},boundary=()=>{} }) {
        if(!path.isAbsolute(directory) || !/^[a-zA-Z0-9_-]+$/.test(storageId)) fail('invalid-adopted-legacy-location');
        this.directory=directory; this.storageId=storageId;
        this.store=new AdoptedLegacyJournalRepository(db,campaign,{ guardWrite:()=>{ this.assertOwner(); guardWrite(); } });
        this.assertOwner=()=>{
            assertCurrent();
            if(!fs.existsSync(directory) || fs.lstatSync(directory).isSymbolicLink()) fail('missing-adopted-legacy-owner');
            this.store.owner(); this.store.control();
        };
        this.assertOwner();
        this.guardWrite=()=>{ this.assertOwner(); this.store.assertWritable(); guardWrite(); };
        this.instance=this.store.control().instance;
        this.binding=()=>new CampaignRepository(db).binding();
        this.files=new AdoptedLegacyFileRepository(db,campaign,{ directory,storageId,guardWrite:this.guardWrite,boundary });
        this.file=suffix=>{
            if(!/^\.[a-zA-Z0-9_.-]+$/.test(suffix)) fail('invalid-adapter-target');
            const file=path.join(directory,storageId+suffix);
            if(fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) fail('adopted-legacy-symlink-refused');
            return file;
        };
        this.repository=lookup=>new AdoptedLegacyDraftRepository(db,campaign,{ directory,storageId,campaignInstance:this.instance,lookup,file:this.file('.drafts.json'),guardWrite:this.guardWrite,boundary,assertCurrent:()=>this.transitionCurrent?.() });
        this.journal=(targets={},lookup={})=>createLegacyAcceptanceJournal({ directory,storageId,campaignInstance:this.instance,targets,allowDraftTarget:true,boundary,guardWrite:this.guardWrite,persistence:this.store.persistence(lookup) });
        this.lifecycle=createDraftLifecycleService({ directory,authorityDirectory:path.join(directory,'authority'),adopted:{ assertOwner:()=>this.assertOwner(),assertRequestCurrent:()=>this.transitionCurrent?.(),repository:(_id,_instance,lookup)=>this.repository(lookup),journal:()=>this.journal(),stateToken:()=>this.stateToken() } });
    }
    stateToken() {
        this.assertOwner(); const control=this.store.control();
        const { campaignId,incarnation,generation,nonce }=this.binding(),epoch=this.store.owner().epoch;
        return { format:'legacy-state-save-token-v1',binding:'adopted-legacy-storage-v1',campaignInstance:this.instance,head:control.head,storageToken:'adopted-legacy-storage-v1:'+digest({ anchor:control.storage_token,campaignId,incarnation,generation,nonce,epoch }),
            draftVersion:byteVersion(readExact(this.file('.drafts.json'))),stateVersion:'legacy-state-current-v1:'+digest({ state:byteVersion(readExact(this.file('.state.json'))),files:control.file_version }) };
    }
    readState() { this.assertOwner(); this.files.recover(); return parseStrictJson(readExact(this.file('.state.json'))) ?? fail('missing-adopted-legacy-state'); }
    archiveBytes() {
        this.assertOwner();
        const bytes=readExact(this.file('.archive.md'));
        if(!bytes && this.store.db.prepare("SELECT 1 FROM adopted_legacy_commands WHERE campaign=? AND status='completed' LIMIT 1").get(this.store.campaign)) fail('missing-adopted-legacy-archive');
        return bytes;
    }
    storyStatus() {
        const exists=this.archiveBytes()!==null,highWater=this.store.control().high_water;
        return { exists,sceneCount:exists?highWater:0,next:{ sceneNumber:highWater+1,sceneId:String(highWater+1).padStart(3,'0') },head:this.store.control().head };
    }
    archiveIndex() {
        this.archiveBytes();
        const value=parseStrictJson(readExact(this.file('.archive.index.json')));
        if(value===null && this.storyStatus().exists || value!==null && !Array.isArray(value)) fail('missing-adopted-legacy-index');
        return value ?? [];
    }
    readScenes(ids) {
        if(!Array.isArray(ids) || ids.length>200 || ids.some(id=>typeof id!=='string' || !/^\d+$/.test(id))) fail('invalid-scene-page');
        return legacyScenesByIds(this.archiveBytes()?.toString('utf8') ?? '',ids);
    }
    archiveExport() {
        this.guardWrite(); const token=this.stateToken(),{ campaignId,incarnation,generation,nonce }=this.binding(),original=this.archiveBytes(),bytes=original ?? Buffer.alloc(0);
        return { bytes,source:{ owner:'legacy-runtime',campaignId,storage:{ incarnation,generation,nonce },head:token.head,stateVersion:token.stateVersion,draftVersion:token.draftVersion },assertCurrent:()=>{
            this.guardWrite();
            if(canonical(this.stateToken())!==canonical(token) || byteVersion(this.archiveBytes())!==byteVersion(original)) fail('export-source-moved');
        } };
    }
    familySuffix(family) {
        if(!['npcs','locations','metadata','mod-enemies-instances','lore','entities','facts','timeline','divergence','overworld','archive.chapters','archive.index','relationship-memory.npc-to-mc','relationship-memory.npc-to-npc'].includes(family) && !/^mod-[a-zA-Z0-9_.-]+$/.test(family)) fail('unknown-adopted-legacy-family');
        return family==='metadata'?'.json':'.'+family+'.json';
    }
    readFamily(family) { this.assertOwner(); this.files.recover(); return parseStrictJson(readExact(this.file(this.familySuffix(family)))); }
    assertOrdinaryWrite() {
        this.guardWrite();
        if(this.store.load().commands.some(command=>command.status!=='completed' || !command.acknowledged)) fail('acceptance-write-owned');
    }
    assertQuiescent() {
        this.assertOwner();
        if(this.store.load().commands.some(command=>command.status!=='completed' || !command.acknowledged)) fail('acceptance-recovery-required');
        if(this.store.db.prepare("SELECT 1 FROM adopted_legacy_file_intents WHERE campaign=? AND status='pending' LIMIT 1").get(this.store.campaign)) fail('legacy-file-recovery-required');
        const drafts=parseStrictJson(readExact(this.file('.drafts.json')));
        if(!drafts || drafts.activeSetId || drafts.sets.some(set=>!['accepted','acknowledged','closed','discarded'].includes(set.state))) fail('pending-draft-requires-explicit-legacy-resolution');
    }
    saveCollection(request,token) {
        if(!request || Object.keys(request).some(key=>!['requestId','family','value'].includes(key)) || typeof request.requestId!=='string' || !/^[a-f0-9-]{36}$/.test(request.requestId)) fail('invalid-checked-collection-save');
        const target=this.familySuffix(request.family); this.assertOwner(); assertSafeCanonicalInput(request);
        const key='legacy-collection-save:'+request.requestId,historical=legacyOperationOutcome(this.store.db,this.store.campaign,{ key,format:'legacy-collection-save-v1',request }) ?? hostOperationOutcome(this.store.db,this.store.campaign,{ key:'collection-save:'+request.requestId,writer:'host.checked-collection-save',request });
        if(historical) return { ...historical,saveToken:this.stateToken() };
        if(this.files.recover()) return this.saveCollection(request,token);
        this.assertOrdinaryWrite();
        if(canonical(token ?? null)!==canonical(this.stateToken())) fail('managed-state-version-conflict');
        if(['npcs','locations','mod-enemies-instances'].includes(request.family) && (!Array.isArray(request.value) || request.value.some(row=>!row || typeof row.id!=='string' || !row.id) || new Set(request.value.map(row=>row.id)).size!==request.value.length)) fail('ambiguous-prepared-records');
        if(request.family==='metadata' && request.value?.id!==this.storageId) fail('storage-rename-requires-lifecycle');
        let value=request.value;
        if(request.family==='archive.index') {
            const current=this.archiveIndex(),core=['sceneId','acceptanceCommandId','revisionId','contentHash'];
            if(!Array.isArray(value) || value.length!==current.length || new Set(value.map(row=>row?.compatibilityRef)).size!==value.length || value.some(row=>!row || core.some(key=>Object.hasOwn(row,key)) || !current.some(entry=>entry.sceneId===row.compatibilityRef))) fail('archive-index-core-replacement-rejected');
            value=current.map(entry=>{ const { compatibilityRef:_ref,...remainder }=value.find(row=>row.compatibilityRef===entry.sceneId); return { ...remainder,...Object.fromEntries(core.filter(key=>Object.hasOwn(entry,key)).map(key=>[key,entry[key]])) }; });
        }
        this.files.publish({ target,domain:'identity-control',format:'legacy-collection-save-v1',key,semantic:canonical(request),result:{ ok:true },after:Buffer.from(JSON.stringify(value,null,2)),expectedVersion:byteVersion(readExact(this.file(target))) });
        return { status:'accepted',value:{ ok:true },saveToken:this.stateToken() };
    }
    saveState(request,token) {
        if(!request || Object.keys(request).some(key=>!['requestId','state'].includes(key)) || typeof request.requestId!=='string' || !/^[a-f0-9-]{36}$/.test(request.requestId)) fail('invalid-checked-state-save');
        this.assertOwner(); assertSafeCanonicalInput(request);
        const key='legacy-state-save:'+request.requestId,historical=legacyOperationOutcome(this.store.db,this.store.campaign,{ key,format:'legacy-state-save-v1',request }) ?? hostOperationOutcome(this.store.db,this.store.campaign,{ key:'state-save:'+request.requestId,writer:'host.checked-state-save',request });
        if(historical) return { ...historical,saveToken:this.stateToken() };
        if(this.files.recover()) return this.saveState(request,token);
        this.guardWrite();
        const journal=this.store.load();
        if(journal.commands.some(command=>command.status!=='completed' || !command.acknowledged)) fail('acceptance-write-owned');
        const previous=this.readState(),expected=this.stateToken(),document=parseStrictJson(readExact(this.file('.drafts.json')));
        verifyManagedStateSave(this.directory,this.storageId,encodeURIComponent(JSON.stringify(token)),request.state,{ expected,document,previous,journal,archive:()=>readExact(this.file('.archive.md')) });
        const after={ ...previous,...request.state,pinnedExcerpts:request.state.pinnedExcerpts ?? previous.pinnedExcerpts };
        if(after.context?.playerCharacter) delete after.playerCreationTemplate;
        this.files.publish({ target:'.state.json',domain:'identity-control',format:'legacy-state-save-v1',key,semantic:canonical(request),result:{ ok:true },after:Buffer.from(JSON.stringify(after,null,2)),expectedVersion:byteVersion(readExact(this.file('.state.json'))) });
        return { status:'accepted',value:{ ok:true },saveToken:this.stateToken() };
    }
    inspectDrafts() { return this.lifecycle.inspect(this.storageId); }
    async transitionDraft(request,token) {
        this.assertOwner();
        if(this.transitionCurrent) fail('legacy-lifecycle-busy');
        this.transitionCurrent=()=>{ if(canonical(token ?? null)!==canonical(this.stateToken())) fail('managed-state-version-conflict'); };
        try { return await this.lifecycle.transition(this.storageId,request); } finally { this.transitionCurrent=null; }
    }
    openAcceptance({ targetRegistry,lookup={} }) {
        this.assertOwner();
        const journal=this.journal(targetRegistry,lookup);
        const readTargetBytes=target=>readExact(this.file(targetRegistry[target] ?? (target==='lore'?'.lore.json':fail('unknown-effect-target'))));
        return { native:false,routed:true,journal,document:journal.load(),instance:this.instance,formatEpoch:this.store.owner().epoch,targetRegistry,storage:{ token:this.stateToken().storageToken },
            readTargetBytes,read:(target,fallback=null)=>parseStrictJson(readTargetBytes(target)) ?? fallback,loadDrafts:()=>this.repository().load(),assertReady:()=>this.guardWrite() };
    }
}
