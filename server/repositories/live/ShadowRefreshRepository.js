import { verifyCanonicalSnapshot } from './verifyCanonicalSnapshot.js';
import { liveTransaction } from '../../db/liveCampaignDb.js';
import { sealedSources,validateMirrors,enemySourceDisposition } from '../../services/canonicalAdoption/source.js';
import { strip,healthProfileRemainder } from '../../services/canonicalAdoption/fields.js';
import { assertLegacyRemainder } from '../../services/canonicalAuthority/remainderFields.js';
import { CampaignRepository } from './CampaignRepository.js';
import { CoreSplitRepository } from './CoreSplitRepository.js';
import { HostStateRepository } from './HostStateRepository.js';
import { createHostRecordFields } from './HostRecordFields.js';
import { createCoreChangeWriter } from './CoreChangeRepository.js';
import { CanonicalRepository } from './CanonicalRepository.js';
import { IdentityRepository } from './IdentityRepository.js';
import { PresenceRepository } from './PresenceRepository.js';
import { HealthRepository } from './HealthRepository.js';
import { InventoryRepository } from './InventoryRepository.js';
import { DraftRepository } from './DraftRepository.js';
import { AcceptanceRepository } from './AcceptanceRepository.js';
import { prepareShadowMaintenanceRemainders } from './ShadowMaintenanceRemainders.js';
import { canonical,digest,fail } from './value.js';

/** Explicit sealed-source refresh, never a gameplay mutation or an acceptance implementation. */
export class ShadowRefreshRepository {
    constructor(db,campaign) { Object.assign(this,{ db,campaign }); }
    refresh({ snapshot,baselineSnapshot,source,remainders,makeLegacyStep,assertCurrent,boundary=()=>{} }) {
        return liveTransaction(this.db,()=>{
            const { db,campaign }=this,input=sealedSources(snapshot); validateMirrors(input.documents);
            const fingerprint=digest([input.manifest.sources,input.manifest.objects]),observation=db.prepare('SELECT * FROM shadow_observations WHERE campaign=? ORDER BY ordinal DESC LIMIT 1').get(campaign);
            if(typeof baselineSnapshot!=='string') fail('shadow-refresh-baseline-required');
            if(typeof assertCurrent!=='function' || typeof makeLegacyStep!=='function') fail('host-shadow-refresh-fence-required');
            assertCurrent();
            if(db.prepare("SELECT count(*) n FROM domain_authority WHERE campaign=? AND stage='shadow' AND first_write=0").get(campaign).n!==6 || db.prepare('SELECT gate FROM campaign_storage WHERE campaign=?').get(campaign)?.gate!=='candidate') fail('shadow-refresh-not-candidate');
            if(!observation || fingerprint!==source.fingerprint || observation.fingerprint!==fingerprint || observation.source_head!==source.head) fail('shadow-refresh-source-mismatch');
            const old=db.prepare('SELECT * FROM shadow_refreshes WHERE campaign=? AND observation=?').get(campaign,observation.ordinal);
            if(old) return { status:'already-refreshed',refreshKey:old.refresh_key,commit:old.commit_sequence };
            if(db.prepare("SELECT 1 FROM shadow_operations WHERE campaign=? AND status IN('captured','divergent') LIMIT 1").get(campaign)) {
                const findings=db.prepare("SELECT DISTINCT error_code code FROM shadow_backlog WHERE campaign=? AND status<>'verified' AND error_code IS NOT NULL ORDER BY error_code").all(campaign);
                throw Object.assign(new Error('shadow-recorded-operation-resolution-required'),{ code:'shadow-recorded-operation-resolution-required',statusCode:409,findings });
            }
            if(db.prepare("SELECT 1 FROM legacy_effect_batches WHERE campaign=? AND status<>'completed' LIMIT 1").get(campaign)) fail('shadow-remainder-recovery-required');
            const split=new CoreSplitRepository(db,campaign),previous=split.join(remainders),state=input.documents.get('state');
            const records=createHostRecordFields(db,campaign,{ onStageIds:state.onStageNpcIds });
            const collections={};
            for(const [family,kind] of [['npcs','npc'],['locations','place'],['mod-enemies-instances','enemy']]) if(input.documents.has(family) || previous[family]) collections[family]=records.entityRows(kind,previous[family] ?? [],input.documents.get(family) ?? []);
            const prepared=new HostStateRepository(db,campaign).prepare({ incoming:state,previous:previous.state,remainders,records });
            // Copy only current source residuals. Removed presentation fields must not
            // be resurrected by the normal partial-save merge adapter.
            const context=strip(state.context,['currentPlaceId','currentFeature','inventoryItems','inventory']);
            if(state.context.playerCharacter) context.playerCharacter=prepared.after.state.context.playerCharacter;
            if(state.context.characterProfileData) context.characterProfileData=healthProfileRemainder(strip(state.context.characterProfileData,state.context.playerCharacter?['name']:[]));
            context.inventoryRemainders=prepared.after.state.context.inventoryRemainders;
            const after=Object.fromEntries([...input.documents].filter(([family])=>!['state','drafts','acceptance','archive.index'].includes(family)).map(([family,value])=>[family,structuredClone(value)]));
            after.state={ ...strip(state,['context','messages','onStageNpcIds','inventoryItems']),context,messages:prepared.after.state.messages };
            Object.assign(after,collections);
            for(const family of enemySourceDisposition(input).superseded) delete after[family];
            const maintenance={ operations:[{ target:'archive',afterBase64:(input.raw.get('archive') ?? Buffer.alloc(0)).toString('base64') },{ target:'index',afterBase64:input.raw.get('archive.index')?.toString('base64') ?? null }] };
            const residuals=prepareShadowMaintenanceRemainders({ db,campaign,record:maintenance,remainders:after });
            for(const [family,value] of Object.entries(residuals)) assertLegacyRemainder(family,value);
            if(records.operations.some(row=>row.kind.startsWith('draft.'))) fail('shadow-refresh-lifecycle-requires-recorded-operation');
            boundary('prepared');
            const allocator=new CampaignRepository(db),commandId=allocator.allocate('command',campaign),sequence=allocator.nextCommit(campaign,'import');
            const write=createCoreChangeWriter({ db,campaign,narrative:new CanonicalRepository(db,campaign,allocator),identity:new IdentityRepository(db,campaign,allocator),presence:new PresenceRepository(db,campaign),health:new HealthRepository(db,campaign),inventory:new InventoryRepository(db,campaign,allocator),drafts:new DraftRepository(db,campaign) });
            const results=new Map(),operations=[...records.operations.filter(row=>row.kind!=='entity.retire'),...records.operations.filter(row=>row.kind==='entity.retire')];
            for(const operation of operations) { const result=write(operation,{ sequence,commandId,guard:()=>{ assertCurrent(); return true; } }); results.set(canonical([result.domain,result.id,result.key ?? result.id]),result); }
            boundary('core'); split.refreshShadowLayouts(Object.fromEntries(input.documents));
            const record={ format:'sealed-shadow-refresh-v1',manifest:input.manifest,raw:Object.fromEntries([...input.raw].map(([family,bytes])=>[family,bytes.toString('base64')])) },recordDigest=digest(record),refreshKey='sealed-refresh:'+recordDigest;
            const container=operations.find(row=>row.kind==='entity.create' && row.entityKind==='container')?.entity ?? null;
            db.prepare('INSERT INTO shadow_refreshes VALUES (?,?,?,?,?,?,?,?,?)').run(campaign,refreshKey,observation.ordinal,fingerprint,canonical(record),recordDigest,sequence,commandId,container);
            const provenance=allocator.allocate('evidence',campaign),changeSet=allocator.allocate('change-set',campaign);
            db.prepare('INSERT INTO provenance VALUES (?,?,?,?,?,?)').run(campaign,provenance,sequence,'migration','host.shadow-refresh',canonical({ refreshKey,sourceDigest:fingerprint,recordDigest }));
            db.prepare('INSERT INTO change_sets VALUES (?,?,?,?,?)').run(campaign,changeSet,sequence,commandId,provenance);
            for(const result of results.values()) db.prepare('INSERT INTO change_set_records VALUES (?,?,?,?,?,?)').run(campaign,changeSet,result.domain,result.id,result.token ?? result.revisionId ?? `row-v1:${result.key ?? result.id}:${result.version}`,result.key ?? result.id);
            db.prepare('UPDATE campaign_storage SET state_version=state_version+1 WHERE campaign=?').run(campaign);
            db.prepare("INSERT INTO dirty_artifacts(campaign,kind,artifact_key,source_commit,source_version) VALUES (?,'compatibility-export','campaign',?,?) ON CONFLICT(campaign,kind,artifact_key) DO UPDATE SET source_commit=excluded.source_commit,source_version=excluded.source_version").run(campaign,sequence,`head-v1:${sequence}`);
            const verification=verifyCanonicalSnapshot({ db,snapshot,baselineSnapshot,remainders:residuals });
            if(verification.status!=='verified') { const error=new Error('shadow-refresh-independent-comparison-failed'); error.findings=verification.findings; throw error; }
            boundary('verified');
            const step=makeLegacyStep(residuals),effects=new AcceptanceRepository(db,campaign);
            effects.commitEffects({ commandId },{ inputs:canonical({ legacySteps:[step] }) });
            boundary('before-commit'); assertCurrent();
            return { status:'refreshed',refreshKey,commit:sequence,remainderReconciliationRequired:true };
        });
    }
}
