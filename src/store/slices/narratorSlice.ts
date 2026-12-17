import type { StateCreator } from 'zustand';
import type { NarratorRequest,NarratorSnapshot } from '@narrative/engine/contracts/narratorDirection';

export interface NarratorProjection {
    campaignId:string;
    available:boolean;
    reason?:string;
    source:{ owner:string; version?:string; storage?:{ campaignId:string; incarnation:string; generation:string; nonce:string } };
    snapshot?:NarratorSnapshot;
    importPreview?:{ text:string; source:string; body_hash:string } | null;
}
export interface NarratorRecord { id:string; kind:'guidance'|'continuity-request'; text:string; scope:'next-turn'|'scene'|'session'|null; status:'active'|'consumed'|'expired'|'removed'|'pending'; version:number; ordinal:number; confirmation:string|null }
export type NarratorSlice = {
    narratorProjection:NarratorProjection|null;
    narratorRecords:NarratorRecord[];
    narratorCursors:{ audit:number; pending:number };
    narratorPreview:{ campaignId:string; text:string; source:'ask-gm'|'absolute-command'|'variant-guidance' }|null;
    narratorPendingRequest:{ campaignId:string; request:NarratorRequest; storage:unknown }|null;
    setNarratorProjection:(view:NarratorProjection|null,records?:NarratorRecord[],cursors?:{audit:number;pending:number})=>void;
    appendNarratorRecords:(records:NarratorRecord[],pending:boolean,next:number)=>void;
    setNarratorPreview:(value:NarratorSlice['narratorPreview'])=>void;
    setNarratorPendingRequest:(value:NarratorSlice['narratorPendingRequest'])=>void;
}
export const createNarratorSlice:StateCreator<NarratorSlice,[],[],NarratorSlice>=set=>({
    narratorProjection:null,narratorRecords:[],narratorCursors:{audit:0,pending:0},narratorPreview:null,narratorPendingRequest:null,
    setNarratorProjection:(narratorProjection,narratorRecords=[],narratorCursors={audit:0,pending:0})=>set({ narratorProjection,narratorRecords,narratorCursors }),
    appendNarratorRecords:(records,pending,next)=>set(state=>({ narratorRecords:[...new Map([...state.narratorRecords,...records].map(row=>[row.id,row])).values()].sort((a,b)=>a.ordinal-b.ordinal),narratorCursors:{...state.narratorCursors,[pending?'pending':'audit']:next} })),
    setNarratorPreview:narratorPreview=>set({ narratorPreview }),
    setNarratorPendingRequest:narratorPendingRequest=>set({ narratorPendingRequest }),
});
