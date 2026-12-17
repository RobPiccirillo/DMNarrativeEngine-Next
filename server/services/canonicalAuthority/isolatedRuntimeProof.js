import { createAuthorityRouter } from './router.js';
import { verifyLiveBackup } from './backup.js';
import { inspectLease } from '../../lib/dataDirectoryLease.js';
import { canonical,digest,fail } from '../../repositories/live/value.js';
import { inspectRecoveryState } from '../../repositories/live/BackupRepository.js';
import { createStorageCatalog } from '../canonicalAdoption/storageCatalog.js';

/** Uses the production locator/repository/readiness path in a disposable root.
 * The proof receives no gameplay mutation authority or provider capability. */
export async function verifyIsolatedProductionRuntime({ backup,runtime,owner }) {
    const manifest=verifyLiveBackup(backup),lease=inspectLease(runtime.dataRoot),deny=()=>fail('isolated-runtime-write-prohibited');
    if(runtime.artifactDigest!==manifest.digest || lease?.pid!==owner.pid || lease?.purpose!=='application-server' || digest(lease?.token)!==owner.tokenDigest) fail('isolated-runtime-lifetime-lease-required');
    const authority=createAuthorityRouter({ dataRoot:runtime.dataRoot,guardWrite:deny,sourceOptions:{ assetRoots:runtime.assetRoots },admissionFence:deny,recoveryFence:deny });
    try {
        const selected=authority.resolve(runtime.storageKey),control=manifest.state.control[0];
        if(!selected.adopted || selected.storage.campaignId!==manifest.state.campaign || selected.stage!==control.stage || selected.epoch!==control.epoch || selected.firstWrite!==Boolean(control.first_write) || selected.gate!==manifest.state.storage.gate) fail('isolated-runtime-authority-conflict');
        const base={ format:'production-router-recovery-v1',stage:selected.stage,epoch:selected.epoch,firstWrite:selected.firstWrite,gate:selected.gate,selection:selected.selection,catalogTombstones:createStorageCatalog(runtime.dataRoot).read().tombstones?.length ?? 0 };
        if(selected.gate==='ready' || selected.legacyAdapter && selected.gate==='candidate') {
            const hydrated=await authority.hydrate(runtime.storageKey);
            if(!hydrated.state || !Array.isArray(hydrated.state.messages)) fail('isolated-runtime-hydration-failed');
            const token=authority.stateToken(runtime.storageKey); if(!token) fail('isolated-runtime-currentness-missing');
            const drafts=await authority.inspectDrafts(runtime.storageKey); if(!drafts) fail('isolated-runtime-drafts-missing');
            const page=selected.selection==='sqlite'?authority.readStory(runtime.storageKey,{ after:0,limit:25 }):null;
            if(page && (!Array.isArray(page.rows) || page.rows.length>25)) fail('isolated-runtime-story-page-unbounded');
            const narrator=selected.selection==='sqlite'?authority.readNarrator(runtime.storageKey):null;
            if(narrator && (!narrator.available || narrator.snapshot.directions.length>8)) fail('isolated-runtime-narrator-read-failed');
            return { ...base,status:'verified-playable-reads',storyLimit:page?25:null,storyHashes:page?page.rows.map(row=>row.hash):[],narrator:narrator?{ snapshotDigest:digest(narrator.snapshot),sourceVersion:narrator.source.version }:null,hydration:'production-service',drafts:'production-service',mutationAuthority:false };
        }
        let rejection=null;
        try { await authority.hydrate(runtime.storageKey); } catch(error) { rejection=error.code ?? error.message; }
        if(!['core-readiness-closed','candidate-authority-unavailable'].includes(rejection)) fail('isolated-runtime-closed-gate-not-enforced');
        const after=authority.resolve(runtime.storageKey);
        if(canonical(after.storage)!==canonical(selected.storage) || after.firstWrite!==selected.firstWrite) fail('isolated-runtime-control-moved');
        return { ...base,status:'verified-closed-gameplay',rejection,mutationAuthority:false };
    } finally {
        authority.close();
        const entry=createStorageCatalog(runtime.dataRoot).inspect(runtime.storageKey),state=inspectRecoveryState(entry.dbFile);
        if(state.semanticDigest!==manifest.state.semanticDigest || canonical(state.storage)!==canonical(manifest.state.storage) || canonical(state.control)!==canonical(manifest.state.control) || canonical(state.head)!==canonical(manifest.state.head)) fail('isolated-runtime-read-mutated-authority');
    }
}
