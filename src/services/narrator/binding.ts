import { isNarratorSnapshot,renderNarratorGuidance } from '@narrative/engine/contracts/narratorDirection';
import type { NarratorBinding } from '@narrative/engine/contracts/narratorDirection';
import { getStableIdCampaign,parseStableId } from '@narrative/engine/contracts/identity';

const trusted=new WeakSet<NarratorBinding>();
const canonical=(value:unknown):string=>Array.isArray(value)?'['+value.map(canonical).join(',')+']':value && typeof value==='object'?'{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonical((value as Record<string,unknown>)[key])).join(',')+'}':JSON.stringify(value);
export async function receiveNarratorBinding(binding:NarratorBinding | null | undefined):Promise<NarratorBinding | null> {
    if(!binding) return null;
    const draft=parseStableId(binding.draftId,'draft'),campaign=draft && getStableIdCampaign(draft);
    if(!campaign || !isNarratorSnapshot(binding.snapshot,campaign) || !/^[a-f0-9]{64}$/.test(binding.digest)) throw new Error('narrator-binding-recovery-required');
    const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(canonical(binding.snapshot)));
    if(Array.from(new Uint8Array(bytes),value=>value.toString(16).padStart(2,'0')).join('')!==binding.digest) throw new Error('narrator-binding-recovery-required');
    const copy=structuredClone(binding);
    for(const direction of copy.snapshot.directions) Object.freeze(direction);
    Object.freeze(copy.snapshot.directions); if(copy.snapshot.profile) Object.freeze(copy.snapshot.profile);
    Object.freeze(copy.snapshot); Object.freeze(copy); trusted.add(copy); return copy;
}
export function boundNarratorGuidance(binding:NarratorBinding):string {
    if(!trusted.has(binding) || !binding.usable) throw new Error('narrator-binding-not-current');
    return renderNarratorGuidance(binding.snapshot);
}
