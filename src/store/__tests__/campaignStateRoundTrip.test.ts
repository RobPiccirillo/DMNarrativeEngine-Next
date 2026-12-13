import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Regression guard for a live data-loss bug: `loadCampaignState` read back only
// `{ context, messages, condenser }`, so `pinnedExcerpts` came back undefined,
// hydration defaulted it to [], and the next save wrote that empty array over
// the user's pinned memories.
//
// The server has a preserve-guard for an *omitted* pinnedExcerpts field, but
// every client save path sends the field explicitly, so the guard never fired.
// The round-trip below is the property that actually protects the data.

const PINS = [
    { id: 'pin-1', sceneId: '001', text: 'The bridge burned.', chapterId: 'CH01' },
    { id: 'pin-2', sceneId: '004', text: 'Elara kept the key.', chapterId: 'CH01' },
];

const RECORD = {
    context: { loreRaw: 'lore' },
    messages: [{ id: 'm1', role: 'user', content: 'hello' }],
    condenser: { summary: '', upToIndex: 0 },
    pinnedExcerpts: PINS,
};

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
    fetchMock = vi.fn(async () => ({ ok: true, json: async () => RECORD }));
    vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
});

describe('loadCampaignState', () => {
    it('uses checked saves and lifecycle currentness for an adopted-legacy owner while retaining P3 message markers',async()=>{
        const transport=await import('../campaignStateTransport');
        const token={ format:'legacy-state-save-token-v1' as const,campaignInstance:'instance',head:'head',draftVersion:'draft',stateVersion:'state',storageToken:'adopted-legacy-storage-v1:current' };
        transport.rememberStateSaveToken('rolled-back',token);
        fetchMock.mockImplementation(async()=>({ ok:true,headers:{ get:()=>null },json:async()=>({ ok:true }) }));
        const state={ context:{},messages:[{ id:'assistant',role:'assistant',content:'Selected Story.',draftSetId:'draft',draftHash:'hash',pendingCommit:true }] };
        await transport.putCampaignState('rolled-back',state);
        const [stateUrl,stateRequest]=fetchMock.mock.calls[0];
        expect(stateUrl).toMatch(/\/rolled-back\/core\/state-save$/);
        expect(stateRequest.method).toBe('POST');
        expect(JSON.parse(stateRequest.body).state.messages[0]).toMatchObject(state.messages[0]);
        expect(JSON.parse(decodeURIComponent(stateRequest.headers['X-Phase3-State-Token']))).toEqual(token);
        const lifecycleHeaders=transport.canonicalStorageHeaders('rolled-back');
        expect(JSON.parse(decodeURIComponent(lifecycleHeaders['X-Phase3-State-Token']))).toEqual(token);
        await transport.campaignResourceRequest('rolled-back','/api/campaigns/rolled-back/npcs',{ method:'PUT',body:JSON.stringify([{ id:'keeper',name:'Keeper' }]) });
        const [collectionUrl,collectionRequest]=fetchMock.mock.calls[1];
        expect(collectionUrl).toMatch(/\/rolled-back\/core\/collections\/npcs$/);
        expect(collectionRequest.method).toBe('POST');
        expect(JSON.parse(collectionRequest.body).value).toEqual([{ id:'keeper',name:'Keeper' }]);
    });
    it('reads pinnedExcerpts back off the record', async () => {
        const { loadCampaignState } = await import('../campaignStore');
        const state = await loadCampaignState('c1');
        expect(state?.pinnedExcerpts).toEqual(PINS);
    });

    it('still returns the other persisted fields', async () => {
        const { loadCampaignState } = await import('../campaignStore');
        const state = await loadCampaignState('c1');
        expect(state?.context).toEqual(RECORD.context);
        expect(state?.messages).toEqual(RECORD.messages);
        expect(state?.condenser).toEqual(RECORD.condenser);
    });

    it('defaults pinnedExcerpts to an empty array when the record has none', async () => {
        fetchMock.mockResolvedValueOnce({
            ok: true,
            json: async () => ({ context: {}, messages: [], condenser: null }),
        });
        const { loadCampaignState } = await import('../campaignStore');
        const state = await loadCampaignState('c1');
        expect(state?.pinnedExcerpts).toEqual([]);
    });

    it('returns null when the campaign has no saved state', async () => {
        fetchMock.mockResolvedValueOnce({ ok: false, json: async () => ({}) });
        const { loadCampaignState } = await import('../campaignStore');
        expect(await loadCampaignState('missing')).toBeNull();
    });

    it('survives a save/load round trip without dropping pins', async () => {
        const { loadCampaignState, saveCampaignState } = await import('../campaignStore');

        // What the client would persist for a campaign that has pins.
        let persisted: Record<string, unknown> | null = null;
        fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
            if (init?.method === 'PUT') {
                persisted = JSON.parse(String(init.body));
                return { ok: true, json: async () => ({ ok: true }) };
            }
            return { ok: true, json: async () => persisted ?? RECORD };
        });

        const loaded = await loadCampaignState('c1');
        await saveCampaignState('c1', loaded!);
        const reloaded = await loadCampaignState('c1');

        expect(persisted).not.toBeNull();
        expect((persisted as { pinnedExcerpts?: unknown }).pinnedExcerpts).toEqual(PINS);
        expect(reloaded?.pinnedExcerpts).toEqual(PINS);
    });
});

it('serializes an unowned creation-sheet HP template separately and consumes it when a PC is created',async()=>{
    const transport=await import('../campaignStateTransport');
    transport.rememberStateSaveToken('empty',{ format:'canonical-state-save-token-v1',campaignId:'canonical',storage:{ incarnation:'i',generation:'g',nonce:'n' },head:'head',draftVersion:'draft',coreVersion:'core',stateVersion:'state' });
    fetchMock.mockImplementation(async()=>({ ok:true,headers:{ get:()=>null },json:async()=>({ ok:true }) }));
    const profile={ name:'',hp:{ current:20,max:20 },notes:'creation notes' };
    await transport.putCampaignState('empty',{ context:{ characterProfileData:profile },messages:[] });
    const empty=JSON.parse(fetchMock.mock.calls[0][1].body).state; expect(empty.context.characterProfileData).toEqual({ name:'',notes:'creation notes' }); expect(empty.playerCreationTemplate).toEqual({ hp:profile.hp }); expect(profile.hp).toEqual({ current:20,max:20 });
    await transport.putCampaignState('empty',{ ...empty,context:{ playerCharacter:{ id:'new-pc',name:'Player' },characterProfileData:{ ...profile,name:'Player' } } });
    const created=JSON.parse(fetchMock.mock.calls[1][1].body).state; expect(created.playerCreationTemplate).toBeUndefined(); expect(created.context.characterProfileData.hp).toEqual(profile.hp);
});

it('reopens an adopted-legacy creation template without treating it as actor health',async()=>{
    const transport=await import('../campaignStateTransport'); transport.rememberStateSaveToken('rolled-template',{ format:'legacy-state-save-token-v1',campaignInstance:'i',head:'h',draftVersion:'d',stateVersion:'s',storageToken:'adopted-legacy-storage-v1:current' });
    const record={ context:{ characterProfileData:{ name:'',notes:'keep' } },messages:[],playerCreationTemplate:{ hp:{ current:7,max:12 } } };
    fetchMock.mockImplementation(async(_url:string,init?:RequestInit)=>({ ok:true,headers:{ get:()=>null },json:async()=>init?.method?{ ok:true }:record }));
    const { loadCampaignState }=await import('../campaignStore'); const displayed=await loadCampaignState('rolled-template'); expect(displayed!.context.characterProfileData.hp).toEqual({ current:7,max:12 });
    await transport.putCampaignState('rolled-template',displayed); const written=JSON.parse(fetchMock.mock.calls[1][1].body).state;
    expect(written.playerCreationTemplate).toEqual(record.playerCreationTemplate); expect(written.context.characterProfileData.hp).toBeUndefined(); expect(written.context.characterProfileData.notes).toBe('keep');
});

it('rejects a queued snapshot after a read or external operation changes its state token',async()=>{
    const transport=await import('../campaignStateTransport'),base={ format:'canonical-state-save-token-v1' as const,campaignId:'canonical',storage:{ incarnation:'i',generation:'g',nonce:'n' },head:'head',draftVersion:'draft',coreVersion:'core-0',stateVersion:'state-0' };
    transport.rememberStateSaveToken('stale',base); const captured=transport.captureStateSaveToken('stale'); transport.rememberStateSaveToken('stale',{ ...base,stateVersion:'state-1',coreVersion:'core-1' });
    await expect(transport.putCampaignState('stale',{ context:{ notes:'old' },messages:[] },captured)).rejects.toThrow('managed-state-version-conflict'); expect(fetchMock).not.toHaveBeenCalled();
});
it('rebases only the causally preceding saves in the same serialized queue',async()=>{
    const transport=await import('../campaignStateTransport'),base={ format:'canonical-state-save-token-v1' as const,campaignId:'canonical',storage:{ incarnation:'i',generation:'g',nonce:'n' },head:'head',draftVersion:'draft',coreVersion:'core-0',stateVersion:'state-0' };
    transport.rememberStateSaveToken('serial',base); let release!:()=>void; const wait=new Promise<void>(resolve=>{ release=resolve; }); let calls=0;
    fetchMock.mockImplementation(async(_url:string,init?:RequestInit)=>{ const ordinal=++calls; if(ordinal===1) await wait; else expect(JSON.parse(decodeURIComponent((init!.headers as Record<string,string>)['X-Phase3-State-Token'])).stateVersion).toBe('state-1'); return { ok:true,headers:{ get:()=>encodeURIComponent(JSON.stringify({ ...base,stateVersion:'state-'+ordinal,coreVersion:'core-'+ordinal })) },json:async()=>({ ok:true }) }; });
    const first=transport.putCampaignState('serial',{ context:{ notes:'first' },messages:[] }),second=transport.putCampaignState('serial',{ context:{ notes:'second' },messages:[] }); release(); await first; await second;
    expect(calls).toBe(2); expect(transport.captureStateSaveToken('serial')!.stateVersion).toBe('state-2');
});
it('does not install an older successful response over a newer read token',async()=>{
    const transport=await import('../campaignStateTransport'),base={ format:'canonical-state-save-token-v1' as const,campaignId:'canonical',storage:{ incarnation:'i',generation:'g',nonce:'n' },head:'head',draftVersion:'draft',coreVersion:'core-0',stateVersion:'state-0' };
    transport.rememberStateSaveToken('late',base); let release!:()=>void; const wait=new Promise<void>(resolve=>{ release=resolve; });
    fetchMock.mockImplementation(async()=>{ await wait; return { ok:true,headers:{ get:()=>encodeURIComponent(JSON.stringify({ ...base,stateVersion:'state-1',coreVersion:'core-1' })) },json:async()=>({ ok:true }) }; });
    const pending=transport.putCampaignState('late',{ context:{},messages:[] }); transport.rememberStateSaveToken('late',{ ...base,stateVersion:'state-2',coreVersion:'core-2' }); const rejected=expect(pending).rejects.toThrow('managed-state-currentness-moved'); release(); await rejected;
    expect(transport.captureStateSaveToken('late')!.stateVersion).toBe('state-2');
});
it('advances a queued manual snapshot through its own preceding tracked head change, while external head changes reject',async()=>{
    const transport=await import('../campaignStateTransport'),base={ format:'canonical-state-save-token-v1' as const,campaignId:'canonical',storage:{ incarnation:'i',generation:'g',nonce:'n' },head:'head-0',draftVersion:'draft',coreVersion:'core-0',stateVersion:'state-0' };
    transport.rememberStateSaveToken('tracked-queue',base);
    let release!:()=>void; const wait=new Promise<void>(resolve=>{ release=resolve; }); let calls=0;
    fetchMock.mockImplementation(async(_url:string,init?:RequestInit)=>{
        const ordinal=++calls; if(ordinal===1) await wait;
        else expect(JSON.parse(decodeURIComponent((init!.headers as Record<string,string>)['X-Phase3-State-Token'])).head).toBe('head-1');
        return { ok:true,headers:{ get:()=>encodeURIComponent(JSON.stringify({ ...base,head:'head-'+ordinal,stateVersion:'state-'+ordinal,coreVersion:'core-'+ordinal })) },json:async()=>({ ok:true }) };
    });
    const first=transport.putCampaignState('tracked-queue',{ context:{ notes:'first tracked edit' },messages:[] }),second=transport.putCampaignState('tracked-queue',{ context:{ notes:'second tracked edit' },messages:[] });
    release(); await first; await second; expect(calls).toBe(2);
    const captured=transport.captureStateSaveToken('tracked-queue');
    transport.rememberStateSaveToken('tracked-queue',{ ...base,head:'other-renderer-head',stateVersion:'external' });
    await expect(transport.putCampaignState('tracked-queue',{ context:{ notes:'stale' },messages:[] },captured)).rejects.toThrow('managed-state-version-conflict');
    expect(calls).toBe(2);
});

it('regenerates a retired inventory view from typed edits and omits it from checked persistence',async()=>{
    const transport=await import('../campaignStateTransport'),{ canonicalInventoryView }=await import('../canonicalInventoryView');
    transport.rememberStateSaveToken('items',{ format:'canonical-state-save-token-v1',campaignId:'canonical',storage:{ incarnation:'i',generation:'g',nonce:'n' },head:'head',draftVersion:'draft',coreVersion:'core',stateVersion:'state',readOnlyProjections:['inventory'] });
    const previous={ inventory:'- Coin',inventoryItems:[{ id:'coin',name:'Coin',qty:1 }] } as unknown as import('../../types').GameContext,next={ ...previous,inventoryItems:[{ ...previous.inventoryItems[0],qty:3 }] };
    const projected=canonicalInventoryView('items',previous,next);expect(projected.inventory).toBe('- 3x Coin');expect(()=>canonicalInventoryView('items',previous,{ ...previous,inventory:'unclassified' },{ inventory:'unclassified' })).toThrow('read-only-inventory-projection');
    fetchMock.mockImplementation(async()=>({ ok:true,headers:{ get:()=>null },json:async()=>({ ok:true }) }));await transport.putCampaignState('items',{ context:projected,messages:[] });const body=JSON.parse(fetchMock.mock.calls[0][1].body).state;
    expect(body.context.inventory).toBeUndefined();expect(body.context.inventoryItems[0].qty).toBe(3);
    await expect(transport.putCampaignState('items',{ context:{ ...projected,inventory:'unclassified' },messages:[] })).rejects.toThrow('read-only-inventory-projection');expect(fetchMock).toHaveBeenCalledTimes(1);
});
