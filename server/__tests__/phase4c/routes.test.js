import express from 'express';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { afterEach,it,expect } from 'vitest';
import { createAuthorityFixtureScope } from '../phase4/authorityFixture.js';
import { createNarratorDirectionRoutes } from '../../routes/narratorDirection.js';
import path from 'node:path';
import fs from 'node:fs';
import { proveLiveRecoveryArtifact } from '../../services/canonicalAuthority/isolatedProof.js';
import { createCampaignFreeze } from '../../services/canonicalAuthority/campaignFreeze.js';
import { createAuthorityRouter } from '../../services/canonicalAuthority/router.js';
import { campaignFreezeRequestScope } from '../../routes/campaignFreeze.js';

const scope=createAuthorityFixtureScope();
afterEach(()=>scope.close());
it('routes only typed narrator commands through production authority, retains replay, fences stale writes and exposes pending audit',async()=>{
    const f=await scope.fixture(),app=express(); app.use(express.json()); app.use(createNarratorDirectionRoutes(f.authority));
    const view=await request(app).get('/api/campaigns/source/narrator'); expect(view.status,JSON.stringify(view.body)).toBe(200);
    const body={ requestId:randomUUID(),expectedContentVersion:0,expectedScopeVersion:0,operation:{ type:'AddTemporaryDirection',text:'Mara never had the key',scope:'next-turn',classification:'continuity-change',confirmedNonFictional:false } };
    const created=await request(app).post('/api/campaigns/source/narrator/commands').set('X-Phase4-Storage',encodeURIComponent(JSON.stringify(view.body.source.storage))).send(body);
    expect(created.status,JSON.stringify(created.body)).toBe(200); expect(created.body.value.pending).toBe(true);
    const replay=await request(app).post('/api/campaigns/source/narrator/commands').send(body);
    expect(replay.body).toMatchObject({ status:'duplicate',value:created.body.value });
    const stale=await request(app).post('/api/campaigns/source/narrator/commands').send({ ...body,requestId:randomUUID() });
    expect(stale.status).toBe(409);
    const active=await request(app).get('/api/campaigns/source/narrator'); expect(active.body.snapshot.directions).toEqual([]);
    const records=await request(app).get('/api/campaigns/source/narrator/records').query({ generation:f.binding.generation,nonce:f.binding.nonce,scopeVersion:active.body.snapshot.scopeVersion });
    expect(records.body.records[0].status).toBe('pending');
    const consume=await request(app).post('/api/campaigns/source/narrator/commands').send({ ...body,operation:{ type:'ConsumeDirection' } });
    expect(consume.status).toBe(409);
},30000);
it('discloses disabled persistent controls for a never-adopted campaign without allocating SQL',async()=>{
    const f=await scope.fixture('shadow'),app=express(); app.use(express.json()); app.use(createNarratorDirectionRoutes(f.authority));
    const result=await request(app).get('/api/campaigns/second/narrator');
    expect(result.body).toMatchObject({ available:false,reason:'canonical-adoption-required',defaultPolicy:'empty-additive' });
});
it('keeps narrator original replay available through the mounted freeze fence while rejecting unseen writes',async()=>{
    const f=await scope.fixture(); f.authority.close();
    const freeze=createCampaignFreeze({ dataRoot:f.root }),authority=createAuthorityRouter({ dataRoot:f.root,guardWrite:id=>freeze.assertWrite(id) }); scope.cleanup.push(()=>authority.close());
    const app=express(); app.use(express.json()); app.use('/api/campaigns/:id',campaignFreezeRequestScope(freeze)); app.use(createNarratorDirectionRoutes(authority));
    const session=freeze.register('source','renderer'),body={ requestId:randomUUID(),expectedContentVersion:0,expectedScopeVersion:0,operation:{ type:'SetNarratorProfile',text:'Keep the voice measured.',classification:'narrator-guidance',confirmedNonFictional:true } };
    const created=await request(app).post('/api/campaigns/source/narrator/commands').set('X-Campaign-Session','renderer').set('X-Campaign-Writer-Epoch',String(session.epoch)).set('X-Phase4-Storage',encodeURIComponent(JSON.stringify(f.binding))).send(body);
    expect(created.status,JSON.stringify(created.body)).toBe(200);
    freeze.prepare('source');
    const replay=await request(app).post('/api/campaigns/source/narrator/commands').send(body);
    expect(replay.body).toMatchObject({ status:'duplicate',value:created.body.value });
    const unseen=await request(app).post('/api/campaigns/source/narrator/commands').send({ ...body,requestId:randomUUID() });
    expect(unseen.status).toBe(409); expect(authority.readNarrator('source').snapshot.profile.text).toBe('Keep the voice measured.');
},30000);
it('proves a real backup with activated narrator metadata in a restricted source-unavailable process',async()=>{
    const f=await scope.fixture(),view=f.authority.readNarrator('source');
    await f.authority.commandNarrator('source',{ requestId:randomUUID(),expectedContentVersion:0,expectedScopeVersion:0,operation:{ type:'SetNarratorProfile',text:'Use spare prose.',classification:'narrator-guidance',confirmedNonFictional:true } },view.source.storage);
    f.authority.close();
    const freeze=createCampaignFreeze({ dataRoot:f.root }),authority=createAuthorityRouter({ dataRoot:f.root,recoveryFence:(id,token)=>freeze.assertFrozen(id,token) });
    scope.cleanup.push(()=>authority.close());
    const prepared=freeze.prepare('source'); await freeze.seal('source',{ token:prepared.token,verifyResolved:()=>{} });
    const backup=path.join(f.root,'narrator-recovery-artifact');
    await authority.backupGeneration('source',{ destination:backup,freezeToken:prepared.token });
    const result=await proveLiveRecoveryArtifact({ backup,unavailableRoots:[f.root],forbiddenRoots:[process.cwd()] });
    scope.cleanup.push(()=>{
        if(!path.basename(result.workspace).startsWith('phase4-isolated-proof-')) throw new Error('unsafe-test-cleanup');
        fs.rmSync(result.workspace,{ recursive:true,force:true });
    });
    expect(result.proof).toMatchObject({ status:'verified',campaign:f.binding.campaignId,productionRuntime:{ mutationAuthority:false,narrator:{ snapshotDigest:expect.any(String),sourceVersion:expect.any(String) } } });
    const manifest=JSON.parse(fs.readFileSync(path.join(backup,'manifest.json'),'utf8'));
    expect(manifest.state.narratorControl).toMatchObject({ owner:'sqlite.narrator',first_write:1 });
},30000);
