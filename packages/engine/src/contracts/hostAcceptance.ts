import { parseStableId,getStableIdCampaign } from './identity.js';
import type { StableId } from './identity';
import { isMutationCommand } from './mutation.js';
import type { MutationProvenance,SourceReference } from './mutation';
import type { ContentVersion,FormatEpoch } from './mutationVocabulary';
import { parseCommandKind } from './mutationVocabulary.js';
import { isGenerationPosition } from './draftLifecycle.js';
import { isLegacyAcceptanceCommand } from './legacyAcceptance.js';
import type { LegacyAcceptanceCommand } from './legacyAcceptance';
import type { CanonicalAcceptanceCandidate } from './canonicalDraftLifecycle';

export interface CanonicalPreparationCommand {
    readonly binding:'canonical-preparation-v1';
    readonly campaignId:StableId<'campaign'>;
    readonly commandId:StableId<'command'>;
    readonly domainId:'narrative-evidence';
    readonly kind:'story.accept';
    readonly provenance:MutationProvenance;
    readonly expectedOwner:'sqlite.canonical';
    readonly expectedFormatEpoch:FormatEpoch;
    readonly expectedVersion:{ readonly mode:'exact';readonly version:ContentVersion };
    readonly idempotency:{ readonly mode:'command-id' };
    readonly payload:CanonicalAcceptanceCandidate;
    readonly sources?:readonly SourceReference[];
    readonly evidence?:readonly SourceReference<'evidence'>[];
}
export type HostAcceptanceCommand=LegacyAcceptanceCommand|CanonicalPreparationCommand;
const record=(value:unknown):value is Record<string,unknown>=>value!==null && typeof value==='object' && !Array.isArray(value);
export function isCanonicalAcceptanceCandidate(value:unknown):value is CanonicalAcceptanceCandidate {
    if(!record(value) || !parseStableId(value.campaignId,'campaign')) return false;
    for(const [field,kind] of [['setId','draft'],['turnReference','turn'],['revisionId','revision']]) { const id=parseStableId(value[field],kind); if(!id || getStableIdCampaign(id)!==value.campaignId) return false; }
    return ['sourceMessageId','assistantMessageId','expectedHead','expectedSelectionVersion','archivedUserText'].every(field=>typeof value[field]==='string')
        && typeof value.hash==='string' && /^story-visible-v1:sha256:[a-f0-9]{64}$/.test(value.hash)
        && (value.metadataVersion===undefined || typeof value.metadataVersion==='string')
        && (value.generationPosition===undefined || isGenerationPosition(value.generationPosition))
        && Object.keys(value).every(key=>['campaignId','setId','turnReference','sourceMessageId','assistantMessageId','revisionId','hash','expectedHead','expectedSelectionVersion','archivedUserText','metadataVersion','generationPosition'].includes(key));
}
export function isCanonicalPreparationCommand(value:unknown):value is CanonicalPreparationCommand {
    const kind=parseCommandKind('story.accept');
    if(!kind || !record(value) || value.binding!=='canonical-preparation-v1' || !isMutationCommand(value,kind,isCanonicalAcceptanceCandidate)) return false;
    return value.domainId==='narrative-evidence' && value.expectedOwner==='sqlite.canonical' && value.payload.campaignId===value.campaignId
        && value.provenance.origin==='current-user-action' && value.provenance.writerId==='host.acceptance'
        && value.expectedVersion.mode==='exact' && value.expectedVersion.version===value.payload.expectedHead && value.idempotency.mode==='command-id';
}
export function isHostAcceptanceCommand(value:unknown):value is HostAcceptanceCommand { return isLegacyAcceptanceCommand(value)||isCanonicalPreparationCommand(value); }
export function acceptanceCampaign(command:HostAcceptanceCommand):string { return command.binding==='legacy-compatibility-v1'?command.campaignInstance:command.campaignId; }
