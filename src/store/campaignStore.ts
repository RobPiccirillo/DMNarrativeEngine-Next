import { campaignResourceRequest } from './campaignStateTransport';
import type { ArchiveChapter, Campaign, LoreChunk, GameContext, ChatMessage, CondenserState, NPCEntry, ArchiveIndexEntry, SemanticFact, EntityEntry, BackupMeta, TimelineEvent, DivergenceRegister, PinnedExcerpt } from '../types';
import { affinityToPcRelation } from '../services/npc/agency/agencyBands';

import { API_BASE as API } from '../lib/apiBase';
import { putCampaignState, readStateSaveToken, captureStateSaveToken,rememberStateSaveToken } from './campaignStateTransport';
import { prepareCampaignLifecycleFreeze,forgetCampaignSession } from './campaignSession';

export type CampaignState = {
    context: GameContext;
    messages: ChatMessage[];
    condenser: CondenserState;
    pinnedExcerpts?: PinnedExcerpt[];
    bookkeepingTurnCounter?: number;
    onStageNpcIds?: string[];
    npcSuggestions?: import('../types').NpcSuggestion[];
    locationSuggestions?: import('../types').LocationSuggestion[];
};

// ─── Campaign CRUD ───

export async function listCampaigns(): Promise<Campaign[]> {
    const res = await fetch(`${API}/campaigns`);
    return res.json();
}

export async function getCampaign(id: string): Promise<Campaign | undefined> {
    const res = await campaignResourceRequest(id, `${API}/campaigns/${id}`);
    if (!res.ok) return undefined;
    return res.json();
}

export async function saveCampaign(campaign: Campaign): Promise<void> {
    await campaignResourceRequest(campaign.id, `${API}/campaigns/${campaign.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...campaign,canonicalStorage:undefined }),
    });
}

export async function createCampaign(campaign: Campaign, requestId: string): Promise<{ canonical: boolean }> {
    const capabilities = await fetch(`${API}/authority/capabilities`);
    if (!capabilities.ok) throw new Error('campaign-creation-capabilities-unavailable');
    const supported = await capabilities.json();
    if (typeof supported.newEmptyInitialization !== 'boolean') throw new Error('invalid-campaign-creation-capabilities');
    if (supported.newEmptyInitialization) {
        const response = await fetch(`${API}/campaigns/${campaign.id}/authority/new-empty`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ requestId, name: campaign.name }),
        });
        if (!response.ok) { const result = await response.json().catch(() => ({})); throw new Error(result.code ?? 'canonical-campaign-creation-failed'); }
        const result = await response.json();
        if (result.stage !== 'ready' || result.authority?.selection !== 'sqlite') throw new Error('canonical-campaign-creation-not-ready');
        // Capture current SQL storage before any defaults, roster or card
        // initialization can write adopted fields through first-party adapters.
        if (!await loadCampaignState(campaign.id) || captureStateSaveToken(campaign.id)?.format !== 'canonical-state-save-token-v1') throw new Error('canonical-campaign-storage-scope-unavailable');
    }
    await saveCampaign(campaign);
    return { canonical: supported.newEmptyInitialization };
}

type DeletionStorage=NonNullable<Campaign['canonicalStorage']>;
const storageFields=['campaignId','adoptionDigest','incarnation','generation','nonce'] as const;
const sameDeletionStorage=(value:unknown,expected:DeletionStorage):boolean=>!!value && typeof value==='object' && storageFields.every(key=>(value as Record<string,unknown>)[key]===expected[key]);
interface DeletionStatus { requestId:string;stage:string;storage:DeletionStorage;freezeToken?:string }
interface DeletionRequest { requestId:string;storage:DeletionStorage;freezeToken?:string;sessionId?:string;initialToken:ReturnType<typeof captureStateSaveToken>;complete?:boolean;work?:Promise<void> }
// Retry identity is operational transport state, scoped to the displayed
// incarnation/currentness. It never supplies fictional state or authority.
const deletionRequests=new Map<string,DeletionRequest>();
async function deletionRequest<T>(id:string,action:string,body?:object):Promise<T> {
    const url=`${API}/campaigns/${id}/authority/${action}`;
    const response=body?await fetch(url,{ method:'POST',headers:{ 'Content-Type':'application/json' },body:JSON.stringify(body) }):await fetch(url);
    const value=await response.json(); if(!response.ok) throw new Error(value.code ?? 'campaign-deletion-failed'); return value as T;
}
export async function deleteCampaign(id: string,expectedStorage?:Campaign['canonicalStorage']): Promise<void> {
    if(!expectedStorage) {
        const response=await campaignResourceRequest(id, `${API}/campaigns/${id}`, { method: 'DELETE' });
        if(!response.ok) { const value=await response.json().catch(()=>({})); throw new Error(value.code ?? 'campaign-deletion-failed'); }
        return;
    }
    if(storageFields.some(key=>typeof expectedStorage[key]!=='string' || !expectedStorage[key])) throw new Error('campaign-deletion-storage-required');
    const storage=Object.freeze(Object.fromEntries(storageFields.map(key=>[key,expectedStorage[key]]))) as DeletionStorage,key=JSON.stringify([id,...storageFields.map(field=>storage[field])]);
    let pending=deletionRequests.get(key);
    if(!pending) { pending={ requestId:crypto.randomUUID(),storage,initialToken:captureStateSaveToken(id) }; deletionRequests.set(key,pending); }
    if(pending.complete) return;
    if(pending.work) return pending.work;
    const command=pending;
    const complete=()=>{
        command.complete=true; forgetCampaignSession(id,command.sessionId);
        const current=captureStateSaveToken(id),original=command.initialToken;
        if(current?.format==='canonical-state-save-token-v1' && current.campaignId===storage.campaignId && current.storage.incarnation===storage.incarnation && current.storage.generation===storage.generation && current.storage.nonce===storage.nonce || current?.format==='legacy-state-save-token-v1' && original?.format==='legacy-state-save-token-v1' && current.campaignInstance===original.campaignInstance && current.storageToken===original.storageToken) rememberStateSaveToken(id,null);
    };
    command.work=(async()=>{
        let existing:DeletionStatus|undefined;
        try { existing=await deletionRequest<DeletionStatus>(id,'delete/status?requestId='+command.requestId); }
        catch(error) { if(!(error instanceof Error) || error.message!=='unknown-delete-operation') throw error; }
        if(existing && (existing.requestId!==command.requestId || !sameDeletionStorage(existing.storage,storage))) throw new Error('campaign-deletion-storage-changed');
        if(existing?.stage==='deleted') { complete(); return; }
        const capability=await fetch(`${API}/authority/capabilities`);
        if(!capability.ok || (await capability.json()).campaignDeletion!==true) throw new Error('campaign-deletion-disabled');
        if(!existing) {
            const status=await deletionRequest<{ adopted:boolean;storage?:DeletionStorage;stage:string }>(id,'status');
            if(status.adopted!==true || !sameDeletionStorage(status.storage,storage)) throw new Error('campaign-deletion-storage-changed');
            if(status.stage==='shadow') throw new Error('campaign-deletion-requires-shadow-abort');
        }
        if(existing?.stage==='release-freeze' && existing.freezeToken) {
            const fence=await deletionRequest<{ phase:string;releasedToken?:string }>(id,'freeze');
            if(fence.phase==='open' && fence.releasedToken===existing.freezeToken) {
                const completed=await deletionRequest<DeletionStatus>(id,'delete/resume',{ requestId:command.requestId,freezeToken:existing.freezeToken,storage });
                if(completed.requestId!==command.requestId || completed.stage!=='deleted' || !sameDeletionStorage(completed.storage,storage)) throw new Error('campaign-deletion-not-complete');
                complete(); return;
            }
        }
        const frozen=await prepareCampaignLifecycleFreeze(id,existing?.freezeToken ?? command.freezeToken); command.freezeToken=frozen.token; command.sessionId=frozen.sessionId;
        const result=await deletionRequest<DeletionStatus>(id,existing?'delete/resume':'delete',{ requestId:command.requestId,freezeToken:frozen.token,storage });
        if(result.requestId!==command.requestId || result.stage!=='deleted' || !sameDeletionStorage(result.storage,storage)) throw new Error('campaign-deletion-not-complete');
        complete();
    })().finally(()=>{ command.work=undefined; });
    return command.work;
}

export async function exportCampaign(id: string): Promise<void> {
    const res = await campaignResourceRequest(id, `${API}/campaigns/${id}/export`);
    if (!res.ok) throw new Error('Export failed');
    const blob = await res.blob();
    const cd = res.headers.get('Content-Disposition') ?? '';
    const fnMatch = cd.match(/filename="([^"]+)"/);
    const filename = fnMatch?.[1] ?? `campaign_${id}.campaign`;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
}

export async function importCampaign(bundle: unknown,choice?: { mode:'continuation'|'copy';requestId:string;storageKey:string }): Promise<{ id: string; name: string }> {
    const portable=typeof bundle==='object' && bundle!==null && 'format' in bundle && bundle.format==='phase4-portable-campaign-v1';
    if(portable && !choice) throw new Error('explicit-portable-import-mode-required');
    const res = await fetch(`${API}/campaigns/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(portable?{ format:'phase4-portable-import-v1',bundle,...choice }:bundle),
    });
    if (!res.ok) { const value = await res.json().catch(() => ({})); throw new Error(value.code ?? value.error ?? 'Import failed'); }
    return res.json();
}

// ─── Campaign State ───

export async function saveCampaignState(campaignId: string, state: CampaignState): Promise<void> {
    const stripped: CampaignState = {
        ...state,
        messages: (captureStateSaveToken(campaignId)?.format==='canonical-state-save-token-v1'?state.messages.slice(-200):state.messages).map((m) => {
            const msg = { ...m };
            delete msg.debugPayload;
            // Smart Retry v1 — ephemerals must never reach disk. A persisted
            // `retryable` yields a Retry button that survives restart with no
            // in-memory payload behind it (dead button → "Context lost" toast).
            delete msg.retryable;
            delete msg.precontext;
            return msg;
        }),
    };
    await putCampaignState(campaignId, stripped);
}

export async function loadCampaignState(campaignId: string): Promise<CampaignState | null> {
    const res = await campaignResourceRequest(campaignId, `${API}/campaigns/${campaignId}/state`);
    if (!res.ok) return null;
    readStateSaveToken(campaignId, res);
    const record = await res.json();
    const token = captureStateSaveToken(campaignId);
    if ((token?.format === 'canonical-state-save-token-v1' || token?.storageToken?.startsWith('adopted-legacy-storage-v1:')) && record.playerCreationTemplate && !record.context?.playerCharacter) {
        record.context = { ...record.context, characterProfileData: { ...record.context?.characterProfileData, hp: record.playerCreationTemplate.hp } };
    }
    // pinnedExcerpts must be read back here. Every save path sends the field
    // explicitly, so the server's omitted-field preserve-guard never fires for
    // them — dropping the field on load means the next save writes [] over the
    // user's pinned memories.
    const { context, messages, condenser, pinnedExcerpts, bookkeepingTurnCounter, onStageNpcIds, npcSuggestions, locationSuggestions } = record;
    return { context, messages, condenser, pinnedExcerpts: pinnedExcerpts ?? [], bookkeepingTurnCounter, onStageNpcIds, npcSuggestions, locationSuggestions };
}

// ─── Lore Chunks ───

export async function saveLoreChunks(campaignId: string, chunks: LoreChunk[]): Promise<void> {
    await campaignResourceRequest(campaignId, `${API}/campaigns/${campaignId}/lore`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(chunks),
    });
}

export async function getLoreChunks(campaignId: string): Promise<LoreChunk[]> {
    const res = await campaignResourceRequest(campaignId, `${API}/campaigns/${campaignId}/lore`);
    return res.json();
}

// ─── NPC Ledger ───

export async function saveNPCLedger(campaignId: string, npcs: NPCEntry[]): Promise<void> {
    await campaignResourceRequest(campaignId, `${API}/campaigns/${campaignId}/npcs`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(npcs),
    });
}

export async function getNPCLedger(campaignId: string): Promise<NPCEntry[]> {
    const res = await campaignResourceRequest(campaignId, `${API}/campaigns/${campaignId}/npcs`);
    if (!res.ok) return [];
    const npcs: NPCEntry[] = await res.json();
    // B2 — lazy migration for existing saves: home pcRelation for any NPC where it's still
    // undefined. populateAgencyFields only runs on UN-populated NPCs, and generated NPCs were
    // born populated:true with pcRelation unset, so legacy NPCs read "[Aff: Neutral]" forever
    // and Phase 2's reaction-menu relationship scoring never saw real drift. Home them here on
    // load regardless of `populated`, mirroring the birth-block fix in profile.ts. Skip PCs
    // (matches populateAgencyFields' !n.isPC filter). Never clobber an explicit value, never
    // touch affinity. Persistence happens via the normal store-update path on the next mutation.
    for (const n of npcs) {
        if (!n.isPC && n.pcRelation === undefined) {
            n.pcRelation = affinityToPcRelation(n.affinity ?? 50);
        }
        // Coerce any scalar NPCEntry fields that were stored as arrays/objects by a pre-coerce
        // fix in the NPC generator (profile.ts). The render prompt asks the model for strings
        // (e.g. "aliases": "Comma separated aliases..."), but models often returned arrays
        // (e.g. ["Scholar", "Caretaker of the Ancients"]) which were assigned verbatim into
        // `string`-typed fields. The corruption threw `TypeError: x.split is not a function`
        // from downstream `.split(',')` call sites (scoring.ts, witnessCapture.ts, etc.) and
        // locked the UI in 'gathering-context' once a chapter was sealed (the only path that
        // routes through the affected rankChapters→extractContextActivations call). Flatten in
        // place here so already-corrupted saves recover on load. Idempotent — no-op on healthy
        // campaigns. Persistence happens via the normal store-update path on the next mutation.
        if (Array.isArray(n.aliases)) n.aliases = (n.aliases as unknown[]).map(String).filter(Boolean).join(', ');
        if (Array.isArray(n.goals)) n.goals = (n.goals as unknown[]).map(String).filter(Boolean).join('; ');
        if (Array.isArray(n.appearance)) n.appearance = (n.appearance as unknown[]).map(String).filter(Boolean).join(' ');
        if (n.disposition && typeof n.disposition !== 'string') n.disposition = String(n.disposition);
        if (n.voice && typeof n.voice !== 'string') n.voice = String(n.voice);
        if (n.personality && typeof n.personality !== 'string') n.personality = String(n.personality);
        if (n.faction && typeof n.faction !== 'string') n.faction = String(n.faction);
        if (n.status && typeof n.status !== 'string') n.status = String(n.status);
        if (n.storyRelevance && typeof n.storyRelevance !== 'string') n.storyRelevance = String(n.storyRelevance);
        if (n.exampleOutput && typeof n.exampleOutput !== 'string') n.exampleOutput = String(n.exampleOutput);
    }
    return npcs;
}

export async function loadArchiveIndex(campaignId: string): Promise<ArchiveIndexEntry[]> {
    const res = await campaignResourceRequest(campaignId, `${API}/campaigns/${campaignId}/archive/index`);
    if (!res.ok) return [];
    return res.json();
}

export async function loadSemanticFacts(campaignId: string): Promise<SemanticFact[]> {
    const res = await campaignResourceRequest(campaignId, `${API}/campaigns/${campaignId}/facts`);
    if (!res.ok) return [];
    return res.json();
}

export async function loadEntities(campaignId: string): Promise<EntityEntry[]> {
    const res = await campaignResourceRequest(campaignId, `${API}/campaigns/${campaignId}/entities`);
    if (!res.ok) return [];
    return res.json();
}

// --- Chapters (Phase 1) ---

export async function loadChapters(campaignId: string): Promise<ArchiveChapter[]> {
    const res = await campaignResourceRequest(campaignId, `${API}/campaigns/${campaignId}/archive/chapters`);
    if (!res.ok) return [];
    return res.json();
}

export async function createChapter(campaignId: string, title?: string): Promise<ArchiveChapter | undefined> {
    const res = await campaignResourceRequest(campaignId, `${API}/campaigns/${campaignId}/archive/chapters`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title }),
    });
    if (!res.ok) return undefined;
    return res.json();
}

export async function createBackup(
    campaignId: string,
    opts: { label?: string; trigger?: string; isAuto?: boolean } = {}
): Promise<{ timestamp: number; hash: string; fileCount: number; skipped?: boolean } | undefined> {
    try {
        const res = await campaignResourceRequest(campaignId, `${API}/campaigns/${campaignId}/backup`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(opts),
        });
        if (res.ok) return await res.json();
    } catch (err) {
        console.warn('[Backup] Create failed:', err);
    }
    return undefined;
}

export async function listBackups(campaignId: string): Promise<BackupMeta[]> {
    try {
        const res = await campaignResourceRequest(campaignId, `${API}/campaigns/${campaignId}/backups`);
        if (res.ok) {
            const data = await res.json();
            return data.backups || [];
        }
    } catch (err) {
        console.warn('[Backup] List failed:', err);
    }
    return [];
}

interface RestoreStatus { requestId:string;timestamp:string;stage:string;storage:DeletionStorage;nextStorage:DeletionStorage;freezeToken:string }
interface RestoreRequest { requestId:string;storage:DeletionStorage;freezeToken?:string;work?:Promise<boolean> }
const restoreRequests=new Map<string,RestoreRequest>();
async function restoreRequest<T>(id:string,action:string,body?:object):Promise<T> {
    const response=body?await fetch(`${API}/campaigns/${id}/${action}`,{ method:'POST',headers:{ 'Content-Type':'application/json' },body:JSON.stringify(body) }):await fetch(`${API}/campaigns/${id}/${action}`);
    const value=await response.json(); if(!response.ok) throw new Error(value.code ?? 'campaign-restoration-failed'); return value as T;
}
export async function restoreBackup(campaignId: string, timestamp: number,expectedStorage?:Campaign['canonicalStorage']): Promise<boolean> {
    const captured=captureStateSaveToken(campaignId);
    if(!expectedStorage && captured?.format==='canonical-state-save-token-v1') {
        const current=await getCampaign(campaignId); expectedStorage=current?.canonicalStorage;
        if(!expectedStorage || expectedStorage.campaignId!==captured.campaignId || (['incarnation','generation','nonce'] as const).some(key=>expectedStorage![key]!==captured.storage[key])) throw new Error('restore-storage-currentness-conflict');
    }
    if(!expectedStorage) {
        if(captured?.storageToken?.startsWith('adopted-legacy-storage-v1:')) throw new Error('restore-requires-ready-sql-owner');
        const res=await campaignResourceRequest(campaignId,`${API}/campaigns/${campaignId}/backups/${timestamp}/restore`,{ method:'POST' }); return res.ok;
    }
    if(!Number.isSafeInteger(timestamp) || timestamp<0 || storageFields.some(key=>typeof expectedStorage![key]!=='string' || !expectedStorage![key])) throw new Error('invalid-generation-restore-request');
    const storage=Object.freeze(Object.fromEntries(storageFields.map(key=>[key,expectedStorage![key]]))) as DeletionStorage;
    const key=JSON.stringify([campaignId,timestamp,...storageFields.map(field=>storage[field])]);
    let pending=restoreRequests.get(key);
    if(!pending) { pending={ requestId:crypto.randomUUID(),storage }; restoreRequests.set(key,pending); }
    if(pending.work) return pending.work;
    const command=pending;
    command.work=(async()=>{
        let existing:RestoreStatus|undefined;
        try { existing=await restoreRequest<RestoreStatus>(campaignId,'authority/restore/status?requestId='+command.requestId); }
        catch(error) { if(!(error instanceof Error) || error.message!=='unknown-restore-operation') throw error; }
        const verify=(result:RestoreStatus)=>{
            if(result.requestId!==command.requestId || String(result.timestamp)!==String(timestamp) || !sameDeletionStorage(result.storage,storage)) throw new Error('restore-operation-identity-conflict');
        };
        if(existing) verify(existing);
        if(!existing) {
            const status=await restoreRequest<{ selection:string;gate:string;storage:DeletionStorage }>(campaignId,'authority/status');
            if(status.selection!=='sqlite' || status.gate!=='ready' || !sameDeletionStorage(status.storage,storage)) throw new Error('restore-storage-currentness-conflict');
        }
        let result=existing;
        if(existing?.stage!=='ready') {
            let released=false;
            if(existing?.stage==='release-freeze') {
                const fence=await restoreRequest<{ phase:string;releasedToken?:string }>(campaignId,'authority/freeze');
                released=fence.phase==='open' && fence.releasedToken===existing.freezeToken;
            }
            if(released) command.freezeToken=existing!.freezeToken;
            else {
                const frozen=await prepareCampaignLifecycleFreeze(campaignId,existing?.freezeToken ?? command.freezeToken); command.freezeToken=frozen.token;
                if(!existing) {
                    const fence=await restoreRequest<{ phase:string;token:string }>(campaignId,'authority/freeze');
                    if(fence.token!==frozen.token) throw new Error('campaign-freeze-fence-moved');
                    if(fence.phase==='draining') await restoreRequest(campaignId,'authority/freeze/seal',{ token:frozen.token });
                    else if(fence.phase!=='frozen') throw new Error('campaign-freeze-required');
                }
            }
            const body={ requestId:command.requestId,timestamp,freezeToken:command.freezeToken,storage };
            if(existing) result=await restoreRequest<RestoreStatus>(campaignId,'authority/restore/resume',body);
            else result=(await restoreRequest<{ operation:RestoreStatus }>(campaignId,`backups/${timestamp}/restore`,{ requestId:command.requestId,freezeToken:command.freezeToken,storage })).operation;
            verify(result);
        }
        if(!result || result.stage!=='ready') throw new Error('campaign-restoration-not-ready');
        const current=await restoreRequest<{ storage:DeletionStorage;gate:string }>(campaignId,'authority/status');
        if(current.gate!=='ready' || !sameDeletionStorage(current.storage,result.nextStorage)) throw new Error('restore-result-no-longer-current');
        // Delayed writes retain their captured old tokens and fail at the sink.
        // Rehydration obtains the new generation token through the normal path.
        const token=captureStateSaveToken(campaignId);
        if(token?.format==='canonical-state-save-token-v1' && token.campaignId===storage.campaignId && token.storage.incarnation===storage.incarnation && token.storage.generation===storage.generation && token.storage.nonce===storage.nonce) rememberStateSaveToken(campaignId,null);
        return true;
    })().finally(()=>{ command.work=undefined; });
    return command.work;
}

export async function deleteBackup(campaignId: string, timestamp: number): Promise<boolean> {
    try {
        const res = await campaignResourceRequest(campaignId, `${API}/campaigns/${campaignId}/backups/${timestamp}`, {
            method: 'DELETE',
        });
        return res.ok;
    } catch (err) {
        console.warn('[Backup] Delete failed:', err);
    }
    return false;
}

export async function updateBackup(campaignId: string, timestamp: number, label: string): Promise<boolean> {
    try {
        const res = await campaignResourceRequest(campaignId, `${API}/campaigns/${campaignId}/backups/${timestamp}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ label }),
        });
        return res.ok;
    } catch (err) {
        console.warn('[Backup] Update failed:', err);
    }
    return false;
}

// ─── Timeline ───────────────────────────────────────────────────────────

export async function loadTimeline(campaignId: string): Promise<TimelineEvent[]> {
    const res = await campaignResourceRequest(campaignId, `${API}/campaigns/${campaignId}/timeline`);
    if (!res.ok) return [];
    return res.json();
}

export async function addTimelineEvent(
    campaignId: string,
    event: Omit<TimelineEvent, 'id' | 'source'>
): Promise<TimelineEvent | undefined> {
    const res = await campaignResourceRequest(campaignId, `${API}/campaigns/${campaignId}/timeline`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(event),
    });
    if (!res.ok) return undefined;
    return res.json();
}

export async function removeTimelineEvent(campaignId: string, eventId: string): Promise<boolean> {
    const res = await campaignResourceRequest(campaignId, `${API}/campaigns/${campaignId}/timeline/${eventId}`, {
        method: 'DELETE',
    });
    return res.ok;
}

export async function updateChapter(campaignId: string, chapterId: string, patch: Partial<ArchiveChapter>): Promise<ArchiveChapter | undefined> {
    const res = await campaignResourceRequest(campaignId, `${API}/campaigns/${campaignId}/archive/chapters/${chapterId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
    });
    if (!res.ok) return undefined;
    return res.json();
}

export async function saveDivergenceRegister(campaignId: string, register: DivergenceRegister): Promise<void> {
    await campaignResourceRequest(campaignId, `${API}/campaigns/${campaignId}/divergence`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(register),
    });
}

export async function loadDivergenceRegister(campaignId: string): Promise<DivergenceRegister> {
    const res = await campaignResourceRequest(campaignId, `${API}/campaigns/${campaignId}/divergence`);
    if (!res.ok) return { entries: [], chapterToggles: {}, categoryToggles: {}, lastUpdatedSceneId: '', lastUpdatedAt: 0, version: 2 };
    const data = await res.json();
    return { ...data, chapterToggles: data.chapterToggles ?? {}, categoryToggles: data.categoryToggles ?? {} };
}

export async function saveChapters(campaignId: string, chapters: ArchiveChapter[]): Promise<void> {
    await campaignResourceRequest(campaignId, `${API}/campaigns/${campaignId}/archive/chapters`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(chapters),
    });
}
