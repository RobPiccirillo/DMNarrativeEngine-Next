import { openLiveCampaignDb,liveTransaction } from '../../db/liveCampaignDb.js';
import { CampaignRepository } from './CampaignRepository.js';
import { AuthorityRepository } from './AuthorityRepository.js';
import { CanonicalRepository } from './CanonicalRepository.js';
import { fail } from './value.js';
import { LiveProjectionRepository } from './LiveProjectionRepository.js';
import { assertLegacyRemainder } from '../../services/canonicalAuthority/remainderFields.js';
import { HostDraftRepository } from './HostDraftRepository.js';
import { AcceptanceRepository } from './AcceptanceRepository.js';
import { HostStateRepository } from './HostStateRepository.js';
import { AcceptanceStorageRepository } from './AcceptanceStorageRepository.js';
import { prepareAcceptanceFields } from './AcceptanceFieldRepository.js';
import { HostCollectionRepository } from './HostCollectionRepository.js';
import { HostArchiveRepository } from './HostArchiveRepository.js';
import { ShadowRepository } from './ShadowRepository.js';
import { BackupRepository } from './BackupRepository.js';
import { HostControlRepository } from './HostControlRepository.js';
import { DerivedRecallRepository } from './DerivedRecallRepository.js';
import { AdoptedLegacyRuntimeRepository } from './AdoptedLegacyRuntimeRepository.js';
import { AdoptedLegacyJournalRepository } from './AdoptedLegacyJournalRepository.js';
import { AuthorityEvidenceRepository } from './AuthorityEvidenceRepository.js';
import { createLegacyAcceptanceJournal } from '../../services/legacyAcceptanceJournal.js';
import { NarratorRepository } from './NarratorRepository.js';
import { HostNarratorRepository } from './HostNarratorRepository.js';

function describeAuthority(db,binding) {
            const campaigns=new CampaignRepository(db),authority=new AuthorityRepository(db,binding.campaignId);
            const current=campaigns.binding(),rows=authority.rows();
            if (['campaignId','adoptionDigest','incarnation','generation','nonce'].some(key=>current[key]!==binding[key])) fail('stale-storage-currentness');
            if(rows[0].stage==='legacy' && rows[0].epoch===1) {
                const latest=db.prepare('SELECT action,generation FROM core_transitions WHERE campaign=? ORDER BY generation DESC LIMIT 1').get(binding.campaignId);
                if(latest?.action!=='abort' || latest.generation!==rows[0].control_generation || current.gate!=='candidate' || rows.some(row=>row.first_write)) fail('missing-adopted-legacy-control');
            } else if(rows[0].stage==='legacy' || rows[0].stage==='shadow' && rows[0].epoch>1) new AdoptedLegacyJournalRepository(db,binding.campaignId).control();
            const legacyAdapter=['legacy','shadow'].includes(rows[0].stage) && Boolean(db.prepare('SELECT 1 FROM adopted_legacy_control WHERE campaign=?').get(binding.campaignId));
            const newEmpty=Boolean(db.prepare('SELECT 1 FROM canonical_genesis WHERE campaign=?').get(binding.campaignId));
            const copied=Boolean(db.prepare("SELECT 1 FROM adoption_decisions WHERE campaign=? AND id='canonical-copy'").get(binding.campaignId));
            return { storage:{ campaignId:current.campaignId,adoptionDigest:current.adoptionDigest,incarnation:current.incarnation,generation:current.generation,nonce:current.nonce },...(copied?{ initialization:'canonical-copy' }:newEmpty?{ initialization:'new-empty' }:{}),gate:current.gate,stage:rows[0].stage,legacyAdapter,epoch:rows[0].epoch,controlGeneration:rows[0].control_generation,firstWrite:Boolean(rows[0].first_write),domains:rows.map(row=>({ domain:row.domain,owner:row.owner,epoch:row.epoch,stage:row.stage })) };
}

/** Inspection cannot reconcile effects, create handles for gameplay or write
 * readiness. Missing/corrupt control is reported by the same status validator. */
export function inspectAuthorityRecovery({ file,binding }) {
    const db=openLiveCampaignDb({ file,mode:'inspect-readonly',binding });
    try {
        const status=describeAuthority(db,binding),evidence=new AuthorityEvidenceRepository(db,binding.campaignId);
        const adoption=evidence.adoption(),readiness=(status.gate==='ready' && ['sqlite','retired'].includes(status.stage) || status.legacyAdapter && ['ready','candidate'].includes(status.gate))?evidence.readiness():null;
        const unresolved={
            effects:db.prepare("SELECT count(*) n FROM legacy_effect_batches WHERE campaign=? AND status<>'completed'").get(binding.campaignId).n,
            acceptances:db.prepare("SELECT count(*) n FROM acceptance_preparations WHERE campaign=? AND disposition='current' AND status<>'acknowledged'").get(binding.campaignId).n,
            legacyAcceptances:db.prepare("SELECT count(*) n FROM adopted_legacy_commands WHERE campaign=? AND (status<>'completed' OR acknowledged=0)").get(binding.campaignId).n,
            legacyFiles:db.prepare("SELECT count(*) n FROM adopted_legacy_file_intents WHERE campaign=? AND status='pending'").get(binding.campaignId).n,
        };
        const backlog=db.prepare("SELECT status,count(*) n FROM shadow_backlog WHERE campaign=? GROUP BY status ORDER BY status").all(binding.campaignId);
        const originalSidecars=db.prepare("SELECT source,hash,bytes FROM adoption_sources WHERE campaign=? AND source LIKE 'authority/%' ORDER BY source").all(binding.campaignId);
        return { status,adoption,readiness,unresolved,backlog,originalSidecars };
    } finally { db.close(); }
}

/** Owns the connection. Consumers receive named operations, never a live handle. */
export function openAuthorityRepository({ file,binding,guardWrite=()=>{} }) {
    const db=openLiveCampaignDb({ file,mode:'open-live',binding });
    try {
        const campaigns=new CampaignRepository(db),authority=new AuthorityRepository(db,binding.campaignId),story=new CanonicalRepository(db,binding.campaignId,campaigns);
        const status=()=>describeAuthority(db,binding);
        function requireSql() {
            const current=status();
            if (!['sqlite','retired'].includes(current.stage)) fail('candidate-authority-unavailable');
            if (current.gate!=='ready') fail('core-readiness-closed');
            if(effects.pendingEffects().length) fail('required-legacy-effects-unresolved');
            return current;
        }
        function project(remainders,options) {
            requireSql();
            for (const [family,value] of Object.entries(remainders)) assertLegacyRemainder(family,value);
            return new LiveProjectionRepository(db,binding.campaignId).project(remainders,options);
        }
        const lifecycle=new HostDraftRepository(db,binding.campaignId,{ guardWrite }),effects=new AcceptanceRepository(db,binding.campaignId);
        const state=new HostStateRepository(db,binding.campaignId,{ guardWrite });
        const collections=new HostCollectionRepository(db,binding.campaignId,{ guardWrite });
        const archive=new HostArchiveRepository(db,binding.campaignId,{ guardWrite });
        const shadow=new ShadowRepository(db,binding.campaignId);
        const backup=new BackupRepository(db);
        const control=new HostControlRepository(db,binding.campaignId,{ guardWrite });
        const narrator=new NarratorRepository(db,binding.campaignId),hostNarrator=new HostNarratorRepository(db,binding.campaignId,{ guardWrite });
        const derivedRecall=new DerivedRecallRepository(db,binding.campaignId,{ guardWrite });
        const acceptance=new AcceptanceStorageRepository(db,binding.campaignId,{ guardWrite });
        const acceptanceStorage=Object.freeze({
            prepareIntent:build=>liveTransaction(db,build),
            load:lookup=>acceptance.load(lookup),createCommand:candidate=>acceptance.createCommand(candidate),begin:(request,storage)=>acceptance.begin(request,storage),
            prepareGroup:(logicalKey,{ plans,frozen,previous,remainders,targetRegistry,candidate,makeLegacyStep,assertCurrent,messageOrdinalOffset=0 })=>{
                const prepared=prepareAcceptanceFields({ db,campaign:binding.campaignId,plans,previous,remainders,targetRegistry,candidate,messageOrdinalOffset });
                return acceptance.closeGroup(logicalKey,{ frozen,changes:prepared.changes,legacySteps:[makeLegacyStep(prepared.remainders)],assertCurrent });
            },
            complete:key=>acceptance.complete(key),acknowledge:(key,head)=>acceptance.acknowledge(key,head),publicationProof:key=>acceptance.publicationProof(key),recordPreparation:(key,value)=>acceptance.recordPreparation(key,value),
        });
        function tokenInfo() {
            requireSql();
            const version=db.prepare('SELECT lifecycle_version FROM campaign_storage WHERE campaign=?').get(binding.campaignId).lifecycle_version;
            return { head:story.head().token,coreVersion:state.version(),draftVersion:`lifecycle-v1:${binding.campaignId}:${version}` };
        }
        function assertOrdinaryWrite() {
            requireSql(); guardWrite();
            if(db.prepare("SELECT 1 FROM acceptance_preparations WHERE campaign=? AND disposition='current' AND status<>'acknowledged' LIMIT 1").get(binding.campaignId)) fail('acceptance-write-owned');
        }
        function assertQuiescent() {
            requireSql(); backup.assertReconciled();
            if(db.prepare("SELECT 1 FROM acceptance_preparations WHERE campaign=? AND disposition='current' AND status<>'acknowledged' LIMIT 1").get(binding.campaignId)) fail('acceptance-recovery-required');
        }
        return Object.freeze({
            status,project,tokenInfo,assertOrdinaryWrite,assertQuiescent,acceptanceStorage,
            readNarrator:()=>{ requireSql(); return narrator.projection(); },
            suspendedNarrator:()=>({ available:false,reason:'canonical-resumption-required',defaultPolicy:'empty-additive',source:{ owner:narrator.control()?.owner ?? 'sqlite.narrator',version:narrator.version(),storage:campaigns.binding() } }),
            narratorRecords:options=>{ requireSql(); const { scopeVersion,...page }=options; if(scopeVersion!==(narrator.scope()?.version ?? 0)) fail('narrator-scope-cursor-conflict'); return narrator.page(page); },
            replayNarrator:request=>hostNarrator.historical(request),
            commandNarrator:(request,storage)=>hostNarrator.execute(request,storage),
            adoptionEvidence:()=>new AuthorityEvidenceRepository(db,binding.campaignId).adoption(),
            readinessEvidence:()=>new AuthorityEvidenceRepository(db,binding.campaignId).readiness(),
            displacedLegacyAcceptance:({ targetRegistry,lookup={} })=>{
                if(!lookup.logicalKey && !lookup.candidate) return null;
                const loaded=acceptance.load(lookup),commands=loaded.commands.filter(row=>row.historicalOnly);
                if(!commands.length) return null;
                if(commands.length!==1) fail('ambiguous-historical-acceptance');
                const document={ ...loaded,commands },closed=()=>fail('historical-command-displaced');
                const journal={ load:()=>document,begin:closed,prepareGroup:closed,apply:closed,complete:closed,recordPreparation:closed,assertPublication:closed,
                    acknowledge:(key,head)=>{ const command=commands.find(row=>row.logicalKey===key); if(command?.outcome.head!==head) fail('invalid-outcome-acknowledgement'); return command.outcome; } };
                return { native:true,routed:true,journal,document,instance:binding.campaignId,targetRegistry,storage:{ token:undefined },read:closed,readTargetBytes:closed,loadDrafts:closed,assertReady:closed };
            },
            legacyReplayAcceptance:({ directory,storageId,targetRegistry,lookup={} })=>{
                const store=new AdoptedLegacyJournalRepository(db,binding.campaignId),control=store.control(),closed=()=>fail('core-readiness-closed');
                const source=createLegacyAcceptanceJournal({ directory,storageId,campaignInstance:control.instance,targets:targetRegistry,allowDraftTarget:true,persistence:store.persistence(lookup),guardWrite:closed });
                // A closed readiness gate permits receipt lookup, never effect
                // reconciliation, publication, file reads or new intent allocation.
                const journal={ load:()=>source.load(),begin:closed,prepareGroup:closed,apply:closed,complete:closed,recordPreparation:closed,
                    acknowledge:(key,head)=>{
                        const command=source.load().commands.find(row=>row.logicalKey===key);
                        if(command?.status!=='completed' || command.outcome?.head!==head) fail('invalid-outcome-acknowledgement');
                        return command.outcome;
                    } };
                return { native:false,routed:true,journal,document:journal.load(),instance:control.instance,formatEpoch:store.owner().epoch,targetRegistry,storage:{ token:undefined },read:closed,readTargetBytes:closed,loadDrafts:closed,assertReady:closed };
            },
            adoptedLegacy:options=>{
                const runtime=new AdoptedLegacyRuntimeRepository(db,binding.campaignId,{ ...options,guardWrite });
                return Object.freeze({ stateToken:()=>runtime.stateToken(),readState:()=>runtime.readState(),saveState:(request,token)=>runtime.saveState(request,token),readFamily:family=>runtime.readFamily(family),saveCollection:(request,token)=>runtime.saveCollection(request,token),storyStatus:()=>runtime.storyStatus(),archiveIndex:()=>runtime.archiveIndex(),readScenes:ids=>runtime.readScenes(ids),archiveExport:()=>runtime.archiveExport(),assertOrdinaryWrite:()=>runtime.assertOrdinaryWrite(),assertQuiescent:()=>runtime.assertQuiescent(),inspectDrafts:()=>runtime.inspectDrafts(),transitionDraft:(request,token)=>runtime.transitionDraft(request,token),openAcceptance:inputs=>runtime.openAcceptance(inputs) });
            },
            derivedRecall:Object.freeze({ claim:key=>{ requireSql(); return derivedRecall.claim(key); },current:(key,source)=>{ requireSql(); guardWrite(); return derivedRecall.current(key,source); },record:(key,source,status)=>{ requireSql(); return derivedRecall.record(key,source,status); } }),
            readControl:alias=>{ requireSql(); return control.read(alias); },
            controlSnapshot:()=>{ requireSql(); return control.snapshot(); },
            replayControl:request=>typeof request?.requestId==='string'?control.historical(request):null,
            setControl:(request,inputs)=>control.set(request,inputs),
            inventoryProjection:()=>Boolean(db.prepare("SELECT 1 FROM legacy_core_layout WHERE campaign=? AND family='state' AND locator='context' AND json_extract(binding,'$.inventoryTextProjection')=1").get(binding.campaignId)),
            recovery:Object.freeze({ state:()=>backup.state(),assertReconciled:()=>backup.assertReconciled(),backup:file=>backup.backup(file),assetReferences:()=>backup.assetReferences(),restoredAssetSource:()=>backup.restoredAssetSource() }),
            shadow:Object.freeze({ observe:(source,key)=>shadow.observe(source,key),failure:code=>shadow.failure(code),status:(source,currentRemainderDigest)=>{ if(typeof currentRemainderDigest!=='function') fail('shadow-remainder-currentness-proof-required'); return shadow.status(source,{ currentRemainderDigest }); },pendingOperations:options=>shadow.pendingOperations(options),projectNext:options=>{ guardWrite(); return shadow.projectNext(options); },projectFrozen:({ assertCurrent,...options })=>liveTransaction(db,()=>{ if(typeof assertCurrent!=='function') fail('frozen-shadow-source-fence-required'); assertCurrent(); const result=shadow.projectNext(options); assertCurrent(); return result; }),refresh:inputs=>shadow.refresh(inputs),verify:inputs=>shadow.verify(inputs) }),
            replayArchive:request=>typeof request?.requestId==='string'?archive.historical(request):null,
            editArchive:(request,inputs)=>archive.edit(request,inputs),
            replayArchiveRemoval:request=>typeof request?.requestId==='string'?archive.historicalRemoval(request):null,
            removeArchive:(request,inputs)=>archive.remove(request,inputs),
            replayArchiveRename:request=>typeof request?.requestId==='string'?archive.historicalRename(request):null,
            renameArchive:(request,inputs)=>archive.rename(request,inputs),
            saveCollection:(request,inputs)=>collections.save(request,inputs),
            replayCollection:request=>typeof request?.requestId==='string'?collections.historical(request):null,
            saveState:(request,inputs)=>state.save(request,inputs),
            replayState:request=>typeof request?.requestId==='string'?state.historical(request):null,
            effects:Object.freeze({ pendingEffects:()=>effects.pendingEffects(),markEffect:(step,state)=>effects.markEffect(step,state) }),
            replayDraft:request=>{ if(typeof request?.transitionId!=='string') return null; const historical=lifecycle.historical(request); return historical?{ ...lifecycle.inspect(),...historical,status:'duplicate' }:null; },
            inspectDrafts:()=>{ requireSql(); return lifecycle.inspect(); },
            transitionDraft:(request,inputs)=>lifecycle.transition(request,inputs),
            readStory:options=>{ requireSql(); return story.page(options); },
            storyStatus:()=>{ requireSql(); return story.status(); },
            readScenes:ids=>{ requireSql(); return story.scenes(ids); },
            exportPage:options=>{ requireSql(); return story.exportPage(options); },
            close:()=>{ if(db.open) db.close(); },
        });
    } catch(error) { db.close(); throw error; }
}
