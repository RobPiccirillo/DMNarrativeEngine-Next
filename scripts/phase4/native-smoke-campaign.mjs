import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { acquireLease } from '../../server/lib/dataDirectoryLease.js';
import { registerCoreAuthority } from '../../server/lib/coreAuthorityBoundary.js';
import { createAuthorityRouter } from '../../server/services/canonicalAuthority/router.js';
import { createCampaignFreeze } from '../../server/services/canonicalAuthority/campaignFreeze.js';
import { createShadowLifecycle } from '../../server/services/canonicalAuthority/shadowLifecycle.js';
import { createCanonicalAuthorityRoutes,rejectRetiredLegacyRoutes } from '../../server/routes/canonicalAuthority.js';
import { createAcceptanceRouter } from '../../server/routes/acceptance.js';
import { createAcceptanceCoordinator } from '../../server/services/acceptanceCoordinator.js';
import { createNarratorDirectionRoutes } from '../../server/routes/narratorDirection.js';
import { storyHash } from '../../server/repositories/live/value.js';

/** Disposable conversion and native HTTP/storage seam for the existing turn runner.
 * Provider traffic is handled by its original observed local-provider transport. */
export async function createNativeSmokeCampaign({ id,state,npcs,locations,index,chapters,register,lore=[] }) {
    const workspace=fs.mkdtempSync(path.join(os.tmpdir(),'phase4-native-smoke-')),root=path.join(workspace,'data'),directory=path.join(root,'campaigns');
    fs.mkdirSync(directory,{ recursive:true });
    const write=(suffix,value)=>fs.writeFileSync(path.join(directory,id+suffix),JSON.stringify(value));
    write('.json',{ id,name:'Disposable Phase 4 smoke' }); write('.state.json',state); write('.npcs.json',npcs); write('.locations.json',locations);
    write('.archive.index.json',index); write('.archive.chapters.json',chapters); write('.divergence.json',register); write('.lore.json',lore);
    const scenes=state.messages.filter(row=>row.role==='assistant' && row.sceneId).map(row=>{
        const ordinal=state.messages.indexOf(row),user=[...state.messages.slice(0,ordinal)].reverse().find(message=>message.role==='user');
        return `## SCENE ${row.sceneId}\n[CHAPTER_ID: ch-001]\n**[USER]**\n${user?.content ?? ''}\n\n**[GM]**\n${row.content}\n\n---\n\n`;
    });
    if(scenes.length) fs.writeFileSync(path.join(directory,id+'.archive.md'),scenes.join(''));
    const lease=acquireLease(root,'application-server'),freeze=createCampaignFreeze({ dataRoot:root });
    // The test runner owns all requests; production capabilities and transactions
    // remain real. No external renderer/session is admitted to this temp root.
    const authority=createAuthorityRouter({ dataRoot:root,recoveryFence:(key,token)=>freeze.assertFrozen(key,token),admissionFence:key=>freeze.openFence(key) });
    const unregister=registerCoreAuthority(directory,authority),proofs=[],accepted=[];
    async function close() {
        unregister(); authority.close(); lease.release();
        for(const proof of proofs) {
            if(path.dirname(proof)!==path.resolve(os.tmpdir()) || !path.basename(proof).startsWith('phase4-isolated-proof-')) throw new Error('unsafe-native-smoke-proof');
            fs.rmSync(proof,{ recursive:true,force:true });
        }
        if(path.dirname(workspace)!==path.resolve(os.tmpdir()) || !path.basename(workspace).startsWith('phase4-native-smoke-')) throw new Error('unsafe-native-smoke-root');
        fs.rmSync(workspace,{ recursive:true,force:true });
    }
    try {
        const lifecycle=createShadowLifecycle({ dataRoot:root,lifetimeLease:lease,authority,freeze,cutoverEnabled:true }),requestId=randomUUID(),preview=await lifecycle.preview(id,{ requestId });
        await lifecycle.publish(id,{ requestId,previewDigest:preview.report.digest });
        const frozen=freeze.prepare(id); await lifecycle.prepare(id,{ requestId,freezeToken:frozen.token }); await lifecycle.convert(id,{ requestId,freezeToken:frozen.token });
        const operation=JSON.parse(fs.readFileSync(path.join(root,'authority/campaign-operations',id,requestId,'operation.json'),'utf8')); proofs.push(operation.cutover.preProofWorkspace,operation.cutover.cutoverProofWorkspace);
        const coordinator=createAcceptanceCoordinator({ directory,authorityRouter:authority }),app=express(); app.use(express.json({ limit:'16mb' }));
        app.use(createCanonicalAuthorityRoutes(authority)); app.use(createNarratorDirectionRoutes(authority)); app.use(createAcceptanceRouter(coordinator,authority)); app.use('/api/campaigns/:id',rejectRetiredLegacyRoutes(authority));
        const families=new Map([['lore','lore'],['timeline','timeline'],['chapters','archive.chapters'],['entities','entities'],['facts','facts'],['divergence','divergence']]);
        app.get('/api/campaigns/:id/:family',(req,res)=>{
            try { const family=families.get(req.params.family); if(!family) return res.status(404).json({ code:'undeclared-native-smoke-route' }); res.json(authority.readFamily(req.params.id,family) ?? []); }
            catch(error) { res.status(409).json({ code:error.code ?? error.message }); }
        });
        app.put('/api/campaigns/:id/:family',async(req,res)=>{
            try {
                const family=families.get(req.params.family); if(!family) return res.status(409).json({ code:'undeclared-native-smoke-write' });
                const token=JSON.parse(decodeURIComponent(req.get('X-Phase3-State-Token') ?? ''));
                const result=await authority.saveCollection(req.params.id,{ requestId:req.get('X-Campaign-Operation-Id') ?? randomUUID(),family,value:req.body },token);
                if(result.saveToken) res.set('X-Phase3-State-Token',encodeURIComponent(JSON.stringify(result.saveToken))); res.json(result);
            } catch(error) { res.status(409).json({ code:error.code ?? error.message }); }
        });
        // Disabled optional retrieval returns explicit unavailable results; it
        // cannot supply canonical fields or invoke a vector/model dependency.
        for(const route of ['archive/semantic-candidates','lore/semantic-candidates']) app.post('/api/campaigns/:id/'+route,(_req,res)=>res.json({ pending:true }));
        app.post('/api/campaigns/:id/rules/search',(_req,res)=>res.json({ ruleIds:[] }));
        const fetch=async(input,init={})=>{
            const url=new URL(String(input),'http://native-smoke.invalid');
            if(url.origin!=='http://native-smoke.invalid') throw new Error('undeclared-native-smoke-origin');
            const method=(init.method ?? 'GET').toLowerCase(); let call=request(app)[method](url.pathname+url.search);
            for(const [key,value] of new Headers(init.headers)) call=call.set(key,value);
            if(init.body) call=call.send(JSON.parse(String(init.body)));
            const response=await call;
            return new Response(response.text,{ status:response.status,headers:Object.fromEntries(Object.entries(response.headers).map(([key,value])=>[key,String(value)])) });
        };
        return { authority,accepted,fetch,close,index:()=>authority.archiveIndex(id),state:()=>authority.hydrate(id).state,token:()=>authority.stateToken(id),npcs:()=>authority.readFamily(id,'npcs'),
            verifyAccepted:async(messageId)=>{
                const before=authority.hydrate(id).state.messages.find(row=>row.id===messageId);
                if(!before?.sceneId || before.pendingCommit) throw new Error('native-smoke-unaccepted-story');
                const expected=storyHash(before.content); authority.close();
                const reopened=authority.hydrate(id).state.messages.find(row=>row.id===messageId),reopenHash=storyHash(reopened?.content ?? '');
                if(expected!==reopenHash || authority.resolve(id).stage!=='retired') throw new Error('native-smoke-reopen-mismatch');
                accepted.push({ accepted:true,acceptedHash:expected,reopenHash });
            } };
    } catch(error) { await close(); throw error; }
}
