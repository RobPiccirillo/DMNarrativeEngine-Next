import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { readStrictJson,publishDurable } from '../../lib/durablePublication.js';
import { canonical,digest,fail } from '../../repositories/live/value.js';

const categories=new Set(['generation','save','acceptance','maintenance','deterministic-effects','optional-writer','backup','restore','migration','campaign-switch']);
/** Durable admission fence, rechecked by sinks after any asynchronous work. */
export function createCampaignFreeze({ dataRoot }) {
    const directory=path.join(path.resolve(dataRoot),'authority/core-freezes'),sessions=new Map(),jobs=new Map(),leases=new Map(),endedLeases=new Map(),requestScope=new AsyncLocalStorage(),boot=randomUUID();
    const file=id=>{ if(typeof id!=='string' || !/^[a-zA-Z0-9_-]+$/.test(id)) fail('invalid-storage-key'); return path.join(directory,id+'.json'); };
    function read(id) {
        const target=file(id);
        if(fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) fail('freeze-symlink-refused');
        const document=readStrictJson(target);
        if (!document) return { format:'campaign-freeze-v1',campaign:id,phase:'open',epoch:0,token:null,required:[],acknowledged:[] };
        const { digest:checksum,...body }=document;
        if (body.format!=='campaign-freeze-v1' || body.campaign!==id || !['open','draining','frozen'].includes(body.phase) || !Number.isSafeInteger(body.epoch) || !Array.isArray(body.required) || !Array.isArray(body.acknowledged) || digest(body)!==checksum) fail('freeze-recovery-required');
        return body;
    }
    function save(document) {
        fs.mkdirSync(directory,{ recursive:true });
        publishDurable(file(document.campaign),Buffer.from(canonical({ ...document,digest:digest(document) })));
        return document;
    }
    const sessionFile=id=>file(id).replace(/\.json$/,'.sessions.json');
    function roster(id) {
        const target=sessionFile(id); if(fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) fail('freeze-session-symlink-refused');
        const document=readStrictJson(target); if(!document) return { format:'campaign-freeze-sessions-v1',campaign:id,active:[],revoked:[] };
        const { digest:checksum,...body }=document;
        if(body.format!=='campaign-freeze-sessions-v1' || body.campaign!==id || !Array.isArray(body.active) || !Array.isArray(body.revoked) || [...body.active,...body.revoked].some(value=>typeof value!=='string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(value)) || new Set([...body.active,...body.revoked]).size!==body.active.length+body.revoked.length || body.revoked.some(session=>!['saved-and-closed','discarded-by-operator'].includes(body.dispositions?.[session]?.disposition) || body.dispositions[session].unsavedMemoryCaptured!==false) || digest(body)!==checksum) fail('freeze-session-recovery-required');
        return body;
    }
    function saveRoster(document) {
        fs.mkdirSync(directory,{ recursive:true }); publishDurable(sessionFile(document.campaign),Buffer.from(canonical({ ...document,digest:digest(document) })));
    }
    const inspect=id=>{ const current=read(id); return { ...current,serverBoot:boot,resumeRequired:current.phase!=='open' && current.boot!==boot,registeredSessions:roster(id).active,revokedSessions:roster(id).revoked }; };
    function register(id,session) {
        if (typeof session!=='string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(session)) fail('invalid-campaign-session');
        const registered=roster(id); if(registered.revoked.includes(session)) fail('campaign-session-revoked');
        if(!registered.active.includes(session)) saveRoster({ ...registered,active:[...registered.active,session].sort() });
        const known=sessions.get(id) ?? new Set(); known.add(session); sessions.set(id,known);
        return inspect(id);
    }
    function assertWrite(id,scope=requestScope.getStore()) {
        const current=read(id);
        if(scope?.session && roster(id).revoked.includes(scope.session)) fail('campaign-session-revoked');
        if (current.phase==='frozen') fail('campaign-frozen');
        if (current.phase==='draining') {
            if(current.boot!==boot) fail('freeze-recovery-required');
            if (!scope || scope.campaign!==id || scope.drain!==current.token || !current.required.includes(scope.session) || current.acknowledged.includes(scope.session) || scope.category!=='save') fail('campaign-draining');
        } else if (current.epoch>0 && (!scope || scope.campaign!==id || scope.epoch!==current.epoch || !sessions.get(id)?.has(scope.session))) fail('stale-campaign-writer');
    }
    function withRequest(scope,action) { return requestScope.run(scope,action); }
    function track(id,category,action) {
        if (!categories.has(category)) fail('unknown-campaign-work-category');
        assertWrite(id);
        const active=jobs.get(id) ?? new Set(); jobs.set(id,active);
        const work=Promise.resolve().then(action); active.add(work);
        const settled=()=>{ active.delete(work); if(!active.size && jobs.get(id)===active) jobs.delete(id); };
        void work.then(settled,settled); return work;
    }
    function prepare(id) {
        const current=read(id);
        if (current.phase!=='open') fail('freeze-already-in-progress');
        return save({ ...current,phase:'draining',epoch:current.epoch+1,token:randomUUID(),boot,required:roster(id).active,acknowledged:[] });
    }
    function beginWork(id,{ session,epoch,category }) {
        if(!sessions.get(id)?.has(session) || !categories.has(category) || !['generation','optional-writer','campaign-switch'].includes(category)) fail('invalid-campaign-work-lease');
        if(epoch!==read(id).epoch) fail('stale-campaign-writer');
        assertWrite(id,{ campaign:id,session,epoch,category });
        const token=randomUUID(),active=jobs.get(id) ?? new Set(); jobs.set(id,active);
        let finish; const work=new Promise(resolve=>{ finish=resolve; }); active.add(work);
        leases.set(token,{ id,session,finish:()=>{ active.delete(work); if(!active.size && jobs.get(id)===active) jobs.delete(id); finish(); } });
        return { token,epoch:read(id).epoch };
    }
    function endWork(id,{ session,token }) {
        const lease=leases.get(token) ?? endedLeases.get(token);
        if(!lease || lease.id!==id || lease.session!==session) fail('invalid-campaign-work-lease');
        if(leases.has(token)) { lease.finish(); leases.delete(token); endedLeases.set(token,{ id,session }); }
        return { ended:true };
    }
    function acknowledge(id,{ session,token,drained }) {
        const current=read(id);
        if (current.phase!=='draining' || current.boot!==boot || token!==current.token || !sessions.get(id)?.has(session) || !current.required.includes(session) || drained!==true) fail('invalid-freeze-acknowledgement');
        if([...leases.values()].some(lease=>lease.id===id && lease.session===session)) fail('campaign-session-work-active');
        return save({ ...current,acknowledged:[...new Set([...current.acknowledged,session])].sort() });
    }
    function resume(id,{ token,expectedEpoch }) {
        const current=read(id);
        if(!['draining','frozen'].includes(current.phase) || current.boot===boot || current.token!==token || current.epoch!==expectedEpoch || jobs.get(id)?.size) fail('invalid-freeze-resume');
        const registered=roster(id),required=[...new Set([...current.required,...registered.active])].filter(session=>!registered.revoked.includes(session)).sort();
        // Keep the original queued-save epoch; rotating token/boot invalidates all
        // final capture proofs while preserving admission of the original drain.
        const revocations=[...(current.revocations ?? [])]; for(const session of registered.revoked) if(!revocations.some(row=>row.session===session)) revocations.push({ session,...registered.dispositions[session] });
        return save({ ...current,phase:'draining',boot,token:randomUUID(),required,acknowledged:[],resumedToken:token,revocations });
    }
    function revokeSession(id,{ token,session,disposition }) {
        const current=read(id),registered=roster(id);
        if(current.phase!=='draining' || current.boot!==boot || current.token!==token || !['saved-and-closed','discarded-by-operator'].includes(disposition)) fail('invalid-session-revocation');
        const active=[...leases].filter(([,lease])=>lease.id===id && lease.session===session);
        if(active.length && disposition!=='discarded-by-operator') fail('campaign-session-work-active');
        const prior=current.revocations?.find(row=>row.session===session);
        if(prior) { if(prior.disposition!==disposition) fail('session-revocation-conflict'); return current; }
        if(!current.required.includes(session)) fail('unknown-freeze-session');
        saveRoster({ ...registered,active:registered.active.filter(value=>value!==session),revoked:[...new Set([...registered.revoked,session])].sort(),dispositions:{ ...registered.dispositions,[session]:{ disposition,unsavedMemoryCaptured:false } } });
        sessions.get(id)?.delete(session);
        for(const [token,lease] of active) { lease.finish(); leases.delete(token); endedLeases.set(token,{ id,session }); }
        return save({ ...current,required:current.required.filter(value=>value!==session),acknowledged:current.acknowledged.filter(value=>value!==session),revocations:[...(current.revocations ?? []),{ session,disposition,unsavedMemoryCaptured:false }] });
    }
    function cancel(id,{ token }) {
        const current=read(id);
        if(!['draining','frozen'].includes(current.phase) || current.boot!==boot || current.token!==token) fail('invalid-freeze-cancellation');
        if(jobs.get(id)?.size) fail('campaign-work-still-active');
        return save({ ...current,phase:'open',epoch:current.epoch+1,token:null,required:[],acknowledged:[],cancelledToken:token });
    }
    function releaseReady(id,{ token,assertReady }) {
        const current=read(id);
        if(current.phase!=='frozen' || current.boot!==boot || current.token!==token || jobs.get(id)?.size || typeof assertReady!=='function') fail('invalid-ready-freeze-release');
        assertReady();
        return save({ ...current,phase:'open',epoch:current.epoch+1,token:null,required:[],acknowledged:[],releasedToken:token });
    }
    function releaseDeleted(id,{ token,incarnation,assertDeleted }) {
        const current=read(id);
        if(current.phase!=='frozen' || current.boot!==boot || current.token!==token || jobs.get(id)?.size || typeof assertDeleted!=='function' || typeof incarnation!=='string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(incarnation)) fail('invalid-deleted-freeze-release');
        assertDeleted();
        const previous=roster(id),history=previous.retiredIncarnations ?? [];
        if(!history.some(row=>row.incarnation===incarnation)) history.push({ incarnation,active:previous.active,revoked:previous.revoked,dispositions:previous.dispositions ?? {} });
        saveRoster({ format:'campaign-freeze-sessions-v1',campaign:id,active:[],revoked:[],retiredIncarnations:history });
        sessions.delete(id);
        return save({ ...current,phase:'open',epoch:current.epoch+1,token:null,required:[],acknowledged:[],releasedToken:token,deletedIncarnation:incarnation });
    }
    async function seal(id,{ token,verifyResolved }) {
        const expected=read(id);
        if (expected.phase!=='draining' || expected.boot!==boot || token!==expected.token || expected.required.some(session=>!expected.acknowledged.includes(session))) fail('renderer-drain-required');
        await Promise.allSettled([...(jobs.get(id) ?? [])]);
        const current=read(id);
        if(canonical(current)!==canonical(expected) || jobs.get(id)?.size) fail('freeze-currentness-conflict');
        await verifyResolved();
        if(canonical(read(id))!==canonical(expected) || jobs.get(id)?.size) fail('freeze-currentness-conflict');
        return save({ ...expected,phase:'frozen' });
    }
    function openFence(id) { assertWrite(id); const current=read(id); if(current.phase!=='open') fail('campaign-not-open'); return digest({ ...current,serverBoot:boot }); }
    function assertFrozen(id,token) {
        const current=read(id);
        if (current.phase!=='frozen' || current.boot!==boot || current.token!==token || jobs.get(id)?.size) fail('campaign-freeze-fence-conflict');
        return digest(current);
    }
    return Object.freeze({ read,inspect,openFence,register,resume,revokeSession,assertWrite,withRequest,track,beginWork,endWork,prepare,acknowledge,cancel,releaseReady,releaseDeleted,seal,assertFrozen });
}
