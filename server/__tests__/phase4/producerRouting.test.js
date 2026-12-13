import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { it,expect,vi } from 'vitest';
import { acquireLease } from '../../lib/dataDirectoryLease.js';
import { createAuthorityRouter } from '../../services/canonicalAuthority/router.js';
import { createCampaignFreeze } from '../../services/canonicalAuthority/campaignFreeze.js';
import { createEmptyCampaignLifecycle } from '../../services/canonicalAuthority/emptyCampaign.js';
import { createCanonicalAuthorityRoutes } from '../../routes/canonicalAuthority.js';
import { useAppStore } from '../../../src/store/useAppStore';
import { saveCampaignState,saveNPCLedger,getNPCLedger,loadCampaignState } from '../../../src/store/campaignStore';
import { campaignResourceRequest,rememberStateSaveToken,captureStateSaveToken } from '../../../src/store/campaignStateTransport';
import { cancelPendingSaves } from '../../../src/store/slices/campaignSlice';

it('executes first-party store edits and collection transport against mounted native SQL owners for every adopted field family',async()=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'phase4-producer-')),lease=acquireLease(root,'application-server'),freeze=createCampaignFreeze({ dataRoot:root });
    const authority=createAuthorityRouter({ dataRoot:root,recoveryFence:(id,token)=>freeze.assertFrozen(id,token),admissionFence:id=>freeze.openFence(id) }),original=useAppStore.getState(),id='producer',calls=[];
    try {
        await createEmptyCampaignLifecycle({ dataRoot:root,lifetimeLease:lease,authority,freeze,enabled:true }).initialize(id,{ requestId:randomUUID(),name:'Producer fixture' });
        const app=express(); app.use(express.json()); app.use(createCanonicalAuthorityRoutes(authority));
        vi.stubGlobal('fetch',async(url,init={})=>{
            const pathname=new URL(String(url),'http://local.test').pathname,method=(init.method ?? 'GET').toLowerCase(); calls.push([method,pathname]);
            let call=request(app)[method](pathname);
            for(const [key,value] of new Headers(init.headers)) call=call.set(key,value);
            if(init.body) call=call.send(JSON.parse(init.body));
            const response=await call;
            return { ok:response.status>=200 && response.status<300,status:response.status,headers:new Headers(Object.entries(response.headers).map(([key,value])=>[key,String(value)])),json:async()=>response.body };
        });
        rememberStateSaveToken(id,authority.stateToken(id));
        const initial=await loadCampaignState(id);
        useAppStore.setState({ activeCampaignId:id,context:initial.context,messages:[],playerCharacter:null,inventoryItems:[],npcLedger:[],characterProfileData:initial.context.characterProfileData });
        const persist=async()=>{
            cancelPendingSaves(); const state=useAppStore.getState();
            await saveCampaignState(id,{ context:state.context,messages:state.messages,onStageNpcIds:state.onStageNpcIds });
        };
        const places=await campaignResourceRequest(id,`/api/campaigns/${id}/locations`,{ method:'PUT',headers:{ 'Content-Type':'application/json' },body:JSON.stringify([{ id:'place',name:'Harbor',description:'Noncore geometry' }]) });
        expect(places.ok).toBe(true);
        useAppStore.getState().updateContext({ playerCharacter:{ id:'pc',name:'Player',isPC:true },characterProfileData:{ ...initial.context.characterProfileData,name:'Player',hp:{ current:9,max:12 } },currentPlaceId:'place',currentFeature:'dock',inventoryItems:[{ id:'item',name:'Key',qty:1,notes:'Noncore note' }] });
        await persist();
        let joined=authority.hydrate(id).state;
        expect(joined.context.playerCharacter.name).toBe('Player'); expect(joined.context.characterProfileData.hp).toMatchObject({ current:9,max:12 });
        expect(joined.context.currentPlaceId).toBe('place'); expect(joined.context.inventoryItems[0]).toMatchObject({ id:'item',qty:1,notes:'Noncore note' });
        useAppStore.getState().updatePlayerCharacter({ name:'Manual renamed player',condition:'wounded' });
        useAppStore.getState().setCharacterProfileData({ ...useAppStore.getState().characterProfileData,hp:{ current:7,max:12 } });
        await persist();
        joined=authority.hydrate(id).state;
        expect(joined.context.playerCharacter).toMatchObject({ name:'Manual renamed player',condition:'wounded' }); expect(joined.context.characterProfileData).toMatchObject({ name:'Manual renamed player',hp:{ current:7,max:12 } });
        await saveNPCLedger(id,[{ id:'npc',name:'Keeper',condition:'healthy',goals:'Noncore goal' }]);
        expect(await getNPCLedger(id)).toMatchObject([{ id:'npc',name:'Keeper',condition:'healthy',goals:'Noncore goal' }]);
        useAppStore.getState().updateContext({ currentFeature:'gate',inventoryItems:[{ ...joined.context.inventoryItems[0],qty:2,equipped:true }] });
        useAppStore.setState({ onStageNpcIds:['npc'] }); await persist();
        const enemies=await campaignResourceRequest(id,`/api/campaigns/${id}/mod-tables/mod.enemies.instances`,{ method:'PUT',headers:{ 'Content-Type':'application/json' },body:JSON.stringify([{ id:'enemy',displayName:'Guard',currentHp:4,maxHp:6,currentBarrier:1,maxBarrier:2,conditions:['stunned'],templateId:'noncore-template' }]) });
        expect(enemies.ok).toBe(true); expect(authority.readFamily(id,'mod-enemies-instances')).toMatchObject([{ displayName:'Guard',currentHp:4,currentBarrier:1,conditions:['stunned'],templateId:'noncore-template' }]);
        joined=authority.hydrate(id).state;
        expect(joined.onStageNpcIds).toEqual(['npc']); expect(joined.context.currentFeature).toBe('gate'); expect(joined.context.inventoryItems[0]).toMatchObject({ qty:2,equipped:true });
        const before=authority.stateToken(id).head;
        await saveNPCLedger(id,[{ ...authority.readFamily(id,'npcs')[0],goals:'Residual edit' }]);
        expect(authority.stateToken(id).head).toBe(before); expect(authority.readFamily(id,'npcs')[0].goals).toBe('Residual edit');
        expect(calls.filter(([method])=>method!=='get').every(([,url])=>url.includes('/core/'))).toBe(true);
        expect(calls.some(([,url])=>url.endsWith('/core/collections/npcs'))).toBe(true); expect(calls.some(([,url])=>url.endsWith('/core/collections/mod-enemies-instances'))).toBe(true);
        expect(captureStateSaveToken(id).format).toBe('canonical-state-save-token-v1');
        authority.close(); expect(authority.hydrate(id).state.context.inventoryItems[0].qty).toBe(2);
    } finally {
        cancelPendingSaves(); rememberStateSaveToken(id,null); useAppStore.setState(original,true); vi.unstubAllGlobals(); authority.close(); lease.release();
        if(path.dirname(root)!==path.resolve(os.tmpdir()) || !path.basename(root).startsWith('phase4-producer-')) throw new Error('unsafe-producer-cleanup');
        fs.rmSync(root,{ recursive:true,force:true });
    }
},60000);
