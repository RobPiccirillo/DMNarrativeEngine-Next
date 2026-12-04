import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach,it,expect } from 'vitest';
import { createCampaignFreeze } from '../../services/canonicalAuthority/campaignFreeze.js';
import { captureFinalLiveSource } from '../../services/canonicalAdoption/finalCapture.js';
import { registerCampaignFreeze } from '../../lib/coreAuthorityBoundary.js';
import { acquireLease } from '../../lib/dataDirectoryLease.js';
import { writeJson } from '../../lib/fileStore.js';
import { captureSnapshot,validateSnapshot } from '../../services/campaignMigration/snapshot.js';
import { openLiveCampaignDb } from '../../db/liveCampaignDb.js';
import { importCanonicalSnapshot } from '../../services/canonicalAdoption/import.js';
import { verifyCanonicalSnapshot } from '../../services/canonicalAdoption/verify.js';
import { readyLifecycle } from '../fixtures/lifecycleCampaign.js';
import { createAcceptanceCoordinator } from '../../services/acceptanceCoordinator.js';
import { maintainLegacyArchive } from '../../services/legacyArchiveMaintenance.js';

const roots=[],cleanup=[];
afterEach(()=>{
    for(const close of cleanup.splice(0)) close();
    for(const root of roots.splice(0)) {
        if(path.dirname(path.resolve(root))!==path.resolve(os.tmpdir()) || !path.basename(root).startsWith('phase4-freeze-')) throw new Error('unsafe-test-cleanup');
        fs.rmSync(root,{ recursive:true,force:true });
    }
});
function fixture() {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'phase4-freeze-')); roots.push(root);
    const dataRoot=path.join(root,'data'),directory=path.join(dataRoot,'campaigns'); fs.mkdirSync(directory,{ recursive:true });
    fs.writeFileSync(path.join(directory,'source.json'),JSON.stringify({ id:'source',name:'Synthetic freeze' }));
    fs.writeFileSync(path.join(directory,'source.state.json'),JSON.stringify({ context:{},messages:[] }));
    const freeze=createCampaignFreeze({ dataRoot }); cleanup.push(registerCampaignFreeze(directory,freeze));
    const options={ dataRoot,artifactRoot:path.join(root,'artifacts'),campaign:'source',artifactKey:'final' };
    return { root,dataRoot,directory,freeze,options };
}
it('rejects an early renderer acknowledgement while its admitted campaign switch is still active',async()=>{
    const f=fixture(); f.freeze.register('source','renderer-one'); f.freeze.register('source','renderer-two');
    const work=f.freeze.beginWork('source',{ session:'renderer-one',epoch:0,category:'campaign-switch' }),prepared=f.freeze.prepare('source');
    expect(()=>f.freeze.acknowledge('source',{ session:'renderer-one',token:prepared.token,drained:true })).toThrow('campaign-session-work-active');
    f.freeze.acknowledge('source',{ session:'renderer-two',token:prepared.token,drained:true });
    let verified=false; await expect(f.freeze.seal('source',{ token:prepared.token,verifyResolved:()=>{ verified=true; } })).rejects.toThrow('renderer-drain-required');
    expect(verified).toBe(false); expect(()=>f.freeze.beginWork('source',{ session:'renderer-two',epoch:prepared.epoch,category:'campaign-switch' })).toThrow('campaign-draining');
    f.freeze.endWork('source',{ session:'renderer-one',token:work.token }); f.freeze.acknowledge('source',{ session:'renderer-one',token:prepared.token,drained:true });
    await f.freeze.seal('source',{ token:prepared.token,verifyResolved:()=>{ verified=true; } }); expect(verified).toBe(true);
});
it('drains two renderer sessions, rejects a delayed admitted save at its sink, and blocks new work',async()=>{
    const f=fixture(),source=path.join(f.directory,'source.state.json'),before=fs.readFileSync(source);
    f.freeze.register('source','tab-one'); f.freeze.register('source','tab-two');
    let resume; const delayed=new Promise(resolve=>{ resume=resolve; });
    const work=f.freeze.track('source','optional-writer',async()=>{ await delayed; writeJson(source,{ context:{ overwritten:true },messages:[] }); });
    const token=f.freeze.prepare('source').token;
    expect(()=>f.freeze.track('source','generation',async()=>{})).toThrow('campaign-draining');
    await expect(f.freeze.seal('source',{ token,verifyResolved:()=>{} })).rejects.toThrow('renderer-drain-required');
    f.freeze.acknowledge('source',{ session:'tab-one',token,drained:true });
    await expect(f.freeze.seal('source',{ token,verifyResolved:()=>{} })).rejects.toThrow('renderer-drain-required');
    resume(); await expect(work).rejects.toThrow('campaign-draining');
    f.freeze.acknowledge('source',{ session:'tab-two',token,drained:true });
    await f.freeze.seal('source',{ token,verifyResolved:()=>{} });
    expect(()=>writeJson(source,{})).toThrow('campaign-frozen');
    expect(fs.readFileSync(source)).toEqual(before);
    expect(()=>createCampaignFreeze({ dataRoot:f.dataRoot }).assertFrozen('source',token)).toThrow('campaign-freeze-fence-conflict');
});
it('fences a legacy maintenance file sink if freeze starts after its durable intent',async()=>{
    const f=fixture(),legacy=await readyLifecycle(f.directory),coordinator=createAcceptanceCoordinator({ directory:f.directory,authorityDirectory:path.join(f.dataRoot,'authority') });
    const ticket=await coordinator.preflight('source',legacy.candidate,legacy.view.saveToken.storageToken),accepted=await coordinator.commit('source',{ ticketId:ticket.ticketId,command:ticket.command,bundle:{ groups:['stakes','prologue','pressure','location','agency','repression','bookkeeping','travel','compute'] } });
    await coordinator.acknowledge('source',accepted.logicalKey,accepted.outcome.head);
    const before=legacy.read('.archive.md'),after=Buffer.from(before.toString('utf8').replace('Selected Story.','Stale maintained wording.'));
    expect(()=>maintainLegacyArchive(f.directory,'source',[{ target:'archive',after }],point=>{ if(point==='before-maintenance-write:archive') f.freeze.prepare('source'); })).toThrow('campaign-draining');
    expect(legacy.read('.archive.md')).toEqual(before);
    const journal=JSON.parse(legacy.read('.acceptance.json'));
    expect(journal.head).toBe(accepted.outcome.head); expect(journal.maintenance.at(-1).status).toBe('pending');
});
it('permits only an unacknowledged renderer drain save during draining and fences it once acknowledged',()=>{
    const f=fixture(),source=path.join(f.directory,'source.state.json'); f.freeze.register('source','tab-one');
    const current=f.freeze.prepare('source'),scope={ campaign:'source',session:'tab-one',category:'save',drain:current.token,epoch:current.epoch };
    f.freeze.withRequest(scope,()=>writeJson(source,{ context:{ flushed:true },messages:[] }));
    f.freeze.acknowledge('source',{ session:'tab-one',token:current.token,drained:true });
    expect(()=>f.freeze.withRequest(scope,()=>writeJson(source,{}))).toThrow('campaign-draining');
});
it('holds admitted renderer generation work until explicit completion and denies generation after freeze',async()=>{
    const f=fixture(); f.freeze.register('source','renderer-one');
    const lease=f.freeze.beginWork('source',{ session:'renderer-one',epoch:0,category:'generation' });
    expect(()=>f.freeze.endWork('source',{ session:'renderer-two',token:lease.token })).toThrow('invalid-campaign-work-lease');
    const prepared=f.freeze.prepare('source');
    expect(()=>f.freeze.cancel('source',{ token:prepared.token })).toThrow('campaign-work-still-active');
    expect(()=>f.freeze.beginWork('source',{ session:'renderer-one',epoch:prepared.epoch,category:'generation' })).toThrow('campaign-draining');
    expect(()=>f.freeze.acknowledge('source',{ session:'renderer-one',token:prepared.token,drained:true })).toThrow('campaign-session-work-active');
    await expect(f.freeze.seal('source',{ token:prepared.token,verifyResolved:()=>{} })).rejects.toThrow('renderer-drain-required');
    f.freeze.endWork('source',{ session:'renderer-one',token:lease.token });
    expect(f.freeze.endWork('source',{ session:'renderer-one',token:lease.token })).toEqual({ ended:true });
    expect(()=>f.freeze.endWork('source',{ session:'renderer-two',token:lease.token })).toThrow('invalid-campaign-work-lease');
    f.freeze.acknowledge('source',{ session:'renderer-one',token:prepared.token,drained:true });
    await f.freeze.seal('source',{ token:prepared.token,verifyResolved:()=>{} });
    expect(()=>f.freeze.beginWork('source',{ session:'renderer-one',epoch:prepared.epoch,category:'generation' })).toThrow('campaign-frozen');
});
it('cancels a quiescence attempt explicitly, rotates its writer epoch, and invalidates old frozen proofs',async()=>{
    const f=fixture(); f.freeze.register('source','renderer');
    const prepared=f.freeze.prepare('source'); f.freeze.acknowledge('source',{ session:'renderer',token:prepared.token,drained:true });
    await f.freeze.seal('source',{ token:prepared.token,verifyResolved:()=>{} });
    const opened=f.freeze.cancel('source',{ token:prepared.token });
    expect(opened).toMatchObject({ phase:'open',epoch:prepared.epoch+1,token:null });
    expect(()=>f.freeze.assertFrozen('source',prepared.token)).toThrow('campaign-freeze-fence-conflict');
    expect(()=>f.freeze.withRequest({ campaign:'source',session:'renderer',epoch:0 },()=>f.freeze.assertWrite('source'))).toThrow('stale-campaign-writer');
    f.freeze.withRequest({ campaign:'source',session:'renderer',epoch:opened.epoch },()=>f.freeze.assertWrite('source'));
});
it('captures and verifies a final sealed live source under the existing lifetime lease without offline reacquisition',async()=>{
    const f=fixture(),lifetimeLease=acquireLease(f.dataRoot,'application-server'); cleanup.push(()=>lifetimeLease.release());
    const token=f.freeze.prepare('source').token; await f.freeze.seal('source',{ token,verifyResolved:()=>{} });
    const before=fs.readFileSync(path.join(f.directory,'source.state.json'));
    expect(()=>captureSnapshot(f.options)).toThrow('lease-busy');
    const captured=captureFinalLiveSource({ options:f.options,lifetimeLease,freeze:f.freeze,freezeToken:token,readHead:()=>null,readBacklog:()=>({ ready:true,operations:[] }) });
    const snapshot=path.join(f.options.artifactRoot,captured.artifactKey,'snapshot');
    expect(captured.manifest.policy).toBe('host-frozen.v1');
    expect(()=>validateSnapshot(snapshot)).toThrow('invalid-identity-binding');
    const db=openLiveCampaignDb({ file:path.join(f.root,'candidate.sqlite'),mode:'create-candidate' }); cleanup.push(()=>{ if(db.open) db.close(); });
    const imported=importCanonicalSnapshot({ db,snapshot });
    expect(verifyCanonicalSnapshot({ db,snapshot,remainders:imported.remainders }).status).toBe('verified');
    expect(fs.readFileSync(path.join(f.directory,'source.state.json'))).toEqual(before);
    expect(()=>captureFinalLiveSource({ options:{ ...f.options,artifactKey:'forged' },lifetimeLease:{ owner:lifetimeLease.owner },freeze:f.freeze,freezeToken:token,readHead:()=>null,readBacklog:()=>({ ready:true }) })).toThrow('lifetime-lease-fence-conflict');
});
for(const changed of ['head','backlog','source']) it(`invalidates final capture on ${changed} movement before sealing`,async()=>{
    const f=fixture(),lifetimeLease=acquireLease(f.dataRoot,'application-server'); cleanup.push(()=>lifetimeLease.release());
    const token=f.freeze.prepare('source').token; await f.freeze.seal('source',{ token,verifyResolved:()=>{} });
    let head=1,backlog={ ready:true,version:1 };
    const options={ ...f.options,fault:point=>{ if(point==='after-copy') {
        if(changed==='head') head=2;
        if(changed==='backlog') backlog={ ready:false,version:2 };
        if(changed==='source') fs.writeFileSync(path.join(f.directory,'source.state.json'),JSON.stringify({ context:{ externallyChanged:true },messages:[] }));
    } } };
    expect(()=>captureFinalLiveSource({ options,lifetimeLease,freeze:f.freeze,freezeToken:token,readHead:()=>head,readBacklog:()=>backlog })).toThrow(changed==='source'?'final-source-fingerprint-changed':'final-source-fence-changed');
    expect(fs.existsSync(path.join(f.options.artifactRoot,'final/snapshot'))).toBe(false);
});

it('retains both renderer obligations across restart and explicitly resumes a closed freeze with fresh acknowledgements',async()=>{
    const f=fixture(); const first=f.freeze.register('source','one'); f.freeze.register('source','two'); const prepared=f.freeze.prepare('source');
    const restarted=createCampaignFreeze({ dataRoot:f.dataRoot });
    expect(()=>restarted.withRequest({ campaign:'source',session:'one',epoch:prepared.epoch,category:'save',drain:prepared.token },()=>restarted.assertWrite('source'))).toThrow('freeze-recovery-required');
    const resumed=restarted.resume('source',{ token:prepared.token,expectedEpoch:prepared.epoch });
    expect(resumed.required).toEqual(['one','two']); expect(resumed.acknowledged).toEqual([]); expect(resumed.token).not.toBe(prepared.token); expect(resumed.epoch).toBe(prepared.epoch);
    expect(()=>restarted.acknowledge('source',{ session:'one',token:resumed.token,drained:true })).toThrow('invalid-freeze-acknowledgement');
    expect(restarted.register('source','one').serverBoot).not.toBe(first.serverBoot); restarted.register('source','two');
    for(const session of ['one','two']) restarted.acknowledge('source',{ session,token:resumed.token,drained:true });
    await restarted.seal('source',{ token:resumed.token,verifyResolved:()=>{} }); expect(restarted.read('source').phase).toBe('frozen'); expect(()=>restarted.assertFrozen('source',prepared.token)).toThrow('campaign-freeze-fence-conflict');
});
it('persists open renderer registration and requires an explicit disposition to revoke a disconnected session',async()=>{
    const f=fixture(); f.freeze.register('source','disconnected');
    const restarted=createCampaignFreeze({ dataRoot:f.dataRoot }),prepared=restarted.prepare('source'); expect(prepared.required).toEqual(['disconnected']);
    await expect(restarted.seal('source',{ token:prepared.token,verifyResolved:()=>{} })).rejects.toThrow('renderer-drain-required');
    expect(()=>restarted.revokeSession('source',{ token:prepared.token,session:'disconnected' })).toThrow('invalid-session-revocation');
    const revoked=restarted.revokeSession('source',{ token:prepared.token,session:'disconnected',disposition:'discarded-by-operator' });
    expect(revoked.revocations).toEqual([{ session:'disconnected',disposition:'discarded-by-operator',unsavedMemoryCaptured:false }]);
    expect(()=>restarted.register('source','disconnected')).toThrow('campaign-session-revoked');
    expect(()=>restarted.withRequest({ campaign:'source',session:'disconnected',epoch:prepared.epoch,drain:prepared.token,category:'save' },()=>restarted.assertWrite('source'))).toThrow('campaign-session-revoked');
    await restarted.seal('source',{ token:prepared.token,verifyResolved:()=>{} }); expect(restarted.read('source').phase).toBe('frozen');
});

it('explicitly revokes an optional writer capability while preserving lost-memory disclosure and sink rejection',async()=>{
    const f=fixture(); f.freeze.register('source','optional'); const work=f.freeze.beginWork('source',{ session:'optional',epoch:0,category:'optional-writer' }),prepared=f.freeze.prepare('source');
    expect(()=>f.freeze.revokeSession('source',{ session:'optional',token:prepared.token,disposition:'saved-and-closed' })).toThrow('campaign-session-work-active');
    f.freeze.revokeSession('source',{ session:'optional',token:prepared.token,disposition:'discarded-by-operator' }); expect(f.freeze.inspect('source').revokedSessions).toContain('optional');
    expect(f.freeze.endWork('source',{ session:'optional',token:work.token })).toEqual({ ended:true }); await f.freeze.seal('source',{ token:prepared.token,verifyResolved:()=>{} });
    expect(()=>f.freeze.withRequest({ campaign:'source',session:'optional',epoch:prepared.epoch,category:'save',drain:prepared.token },()=>f.freeze.assertWrite('source'))).toThrow('campaign-session-revoked');
    expect(f.freeze.read('source').revocations[0].unsavedMemoryCaptured).toBe(false);
});
