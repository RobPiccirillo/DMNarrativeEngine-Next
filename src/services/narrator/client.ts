import type { NarratorOperation,NarratorRequest } from '@narrative/engine/contracts/narratorDirection';
import type { NarratorProjection,NarratorRecord } from '../../store/slices/narratorSlice';
import { useAppStore } from '../../store/useAppStore';
import { API_BASE } from '../../lib/apiBase';
import { campaignSessionHeaders,campaignSessionsEnabled,registerCampaignSession } from '../../store/campaignSession';
import { captureStateSaveToken } from '../../store/campaignStateTransport';

const projectionReads=new Map<string,symbol>();
const storageKey=(value:unknown)=>{
    const storage=value as NarratorProjection['source']['storage'];
    return storage?JSON.stringify([storage.campaignId,storage.incarnation,storage.generation,storage.nonce]):null;
};
const currentStorageKey=(id:string)=>{
    const token=captureStateSaveToken(id);
    return storageKey(token?.format==='canonical-state-save-token-v1'?{campaignId:token.campaignId,...token.storage}:undefined);
};
function projectionRead(id:string,latest=false) {
    const ticket=Symbol(),storage=currentStorageKey(id);
    if(latest) projectionReads.set(id,ticket);
    let switched=false;
    const unsubscribe=useAppStore.subscribe((next,previous)=>{ if(next.activeCampaignId!==previous.activeCampaignId) switched=true; });
    const close=()=>{unsubscribe();if(latest && projectionReads.get(id)===ticket)projectionReads.delete(id);};
    return { close,current:()=>{
        return !switched && useAppStore.getState().activeCampaignId===id && (!latest || projectionReads.get(id)===ticket)
            && storage===currentStorageKey(id);
    } };
}

async function read<T>(url:string,options?:RequestInit):Promise<T> {
    const response=await fetch(url,options),value=await response.json();
    if(!response.ok) throw new Error(value.code ?? `HTTP ${response.status}`);
    return value as T;
}
export async function loadNarratorProjection(id:string):Promise<NarratorProjection> {
    const admission=projectionRead(id,true);
    try {
    const view=await read<Omit<NarratorProjection,'campaignId'>>(`${API_BASE}/campaigns/${id}/narrator`);
    const projection={ ...view,campaignId:id };
    let records:NarratorRecord[]=[];
    const cursors={audit:0,pending:0};
    if(view.available && view.source.storage && view.snapshot) {
        const query=new URLSearchParams({ generation:view.source.storage.generation,nonce:view.source.storage.nonce,scopeVersion:String(view.snapshot.scopeVersion),limit:'50' });
        const audit=await read<{ records:NarratorRecord[]; next:number }>(`${API_BASE}/campaigns/${id}/narrator/records?${query}`);
        query.set('pending','true');
        const pending=await read<{ records:NarratorRecord[]; next:number }>(`${API_BASE}/campaigns/${id}/narrator/records?${query}`);
        records=[...new Map([...audit.records,...pending.records].map(row=>[row.id,row])).values()].sort((a,b)=>a.ordinal-b.ordinal);
        cursors.audit=audit.next; cursors.pending=pending.next;
    }
    const current=useAppStore.getState(),token=captureStateSaveToken(id),sameStorage=(!view.available && !view.source.storage) || token?.format!=='canonical-state-save-token-v1' || currentStorageKey(id)===storageKey(view.source.storage);
    const lifecycle=current.draftLifecycle,lifecycleToken=lifecycle?.saveToken;
    const lifecycleCurrent=lifecycle?.campaignId===id && lifecycleToken?.format==='canonical-state-save-token-v1' && storageKey({campaignId:lifecycleToken.campaignId,...lifecycleToken.storage})===storageKey(view.source.storage);
    const minimumVersion=Math.max(current.narratorProjection?.campaignId===id && storageKey(current.narratorProjection.source.storage)===storageKey(view.source.storage)?current.narratorProjection.snapshot?.contentVersion ?? 0:0,lifecycleCurrent?lifecycle.narratorVersion?.contentVersion ?? 0:0);
    if(admission.current() && sameStorage && (!view.snapshot || view.snapshot.contentVersion>=minimumVersion)) current.setNarratorProjection(projection,records,cursors);
    return projection;
    } finally { admission.close(); }
}
export async function loadNextNarratorPage(id:string,pending=false):Promise<void> {
    const store=useAppStore.getState(),view=store.narratorProjection;
    if(store.activeCampaignId!==id || view?.campaignId!==id || !view.available || !view.source.storage || !view.snapshot) throw new Error('narrator-refresh-required');
    const query=new URLSearchParams({ generation:view.source.storage.generation,nonce:view.source.storage.nonce,scopeVersion:String(view.snapshot.scopeVersion),limit:'50',pending:String(pending),after:String(store.narratorCursors[pending?'pending':'audit']) });
    const admission=projectionRead(id);
    try {
    const page=await read<{ records:NarratorRecord[]; next:number }>(`${API_BASE}/campaigns/${id}/narrator/records?${query}`);
    if(admission.current() && useAppStore.getState().narratorProjection===view) useAppStore.getState().appendNarratorRecords(page.records,pending,page.next);
    } finally { admission.close(); }
}
export async function executeNarratorOperation(id:string,operation?:NarratorOperation):Promise<void> {
    const store=useAppStore.getState();
    if(store.activeCampaignId!==id) throw new Error('narrator-campaign-changed');
    let pending=store.narratorPendingRequest;
    if(operation) {
        const view=store.narratorProjection;
        if(!view?.available || view.campaignId!==id || !view.snapshot || !view.source.storage) throw new Error('narrator-refresh-required');
        if(pending?.campaignId===id) throw new Error('narrator-command-retry-required');
        const request:NarratorRequest={ requestId:crypto.randomUUID(),expectedContentVersion:view.snapshot.contentVersion,expectedScopeVersion:view.snapshot.scopeVersion,operation };
        pending={ campaignId:id,request,storage:view.source.storage }; store.setNarratorPendingRequest(pending);
    }
    if(!pending || pending.campaignId!==id) throw new Error('narrator-command-required');
    let sessionHeaders:Record<string,string>={};
    try { if(campaignSessionsEnabled()) await registerCampaignSession(id); sessionHeaders=campaignSessionHeaders(id); }
    catch(error) { if(operation) throw error; }
    await read(`${API_BASE}/campaigns/${id}/narrator/commands`,{ method:'POST',headers:{ 'Content-Type':'application/json',...sessionHeaders,'X-Phase4-Storage':encodeURIComponent(JSON.stringify(pending.storage)) },body:JSON.stringify(pending.request) });
    if(useAppStore.getState().activeCampaignId===id) useAppStore.getState().setNarratorPendingRequest(null);
    await loadNarratorProjection(id);
}
