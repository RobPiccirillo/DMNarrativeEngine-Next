import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.resetModules(); });

it('waits for both lifecycle renderer drains and acknowledges only its own renderer',async()=>{
    vi.useFakeTimers(); let own='',phase='open',otherReady=false; const acknowledged:string[]=[],drain=vi.fn(async()=>{});
    const fence=()=>({ phase,epoch:phase==='open'?0:1,token:phase==='open'?null:'freeze',required:phase==='open'?[]:[own,'other'],acknowledged:[...acknowledged,...(otherReady?['other']:[])] });
    vi.stubGlobal('fetch',vi.fn(async(url:string,init?:RequestInit)=>{
        const action=url.split('/authority/')[1],body=init?.body?JSON.parse(String(init.body)):{};
        if(action==='session') own=body.session;
        if(action==='freeze/prepare') phase='draining';
        if(action==='freeze/acknowledge') acknowledged.push(body.session);
        return { ok:true,json:async()=>fence() };
    }));
    const client=await import('../campaignSession'); client.enableCampaignSessions({ drain,revoke:vi.fn() });
    let settled=false; const prepared=client.prepareCampaignLifecycleFreeze('campaign').then(result=>{ settled=true; return result; });
    await vi.advanceTimersByTimeAsync(0); expect(drain).toHaveBeenCalledTimes(1); expect(acknowledged).toEqual([own]); expect(settled).toBe(false);
    otherReady=true; await vi.advanceTimersByTimeAsync(200); expect(await prepared).toEqual({ token:'freeze',sessionId:own }); expect(acknowledged).toEqual([own]);
    client.forgetCampaignSession('campaign',own); expect(()=>client.captureCampaignQueueAdmission('campaign')).toThrow('campaign-queue-closed');
});

it('keeps lifecycle readiness blocked when its local save drain fails',async()=>{
    vi.useFakeTimers(); let own='',phase='open'; const acknowledgements:string[]=[];
    const fence=()=>({ phase,epoch:phase==='open'?0:1,token:phase==='open'?null:'freeze',required:phase==='open'?[]:[own],acknowledged:[] });
    vi.stubGlobal('fetch',vi.fn(async(url:string,init?:RequestInit)=>{
        const action=url.split('/authority/')[1],body=init?.body?JSON.parse(String(init.body)):{};
        if(action==='session') own=body.session; if(action==='freeze/prepare') phase='draining'; if(action==='freeze/acknowledge') acknowledgements.push(body.session);
        return { ok:true,json:async()=>fence() };
    }));
    const client=await import('../campaignSession'); client.enableCampaignSessions({ drain:async()=>{ throw new Error('unsaved-state'); },revoke:vi.fn() });
    await expect(client.prepareCampaignLifecycleFreeze('campaign')).rejects.toThrow('unsaved-state'); expect(acknowledgements).toEqual([]); expect(phase).toBe('draining');
});

it('holds host switch leases for both campaigns across asynchronous navigation and releases them on failure',async()=>{
    vi.useFakeTimers();
    const active=new Set<string>(),ended:string[]=[],categories:string[]=[];
    vi.stubGlobal('fetch',vi.fn(async(url:string,init?:RequestInit)=>{
        const campaign=url.match(/campaigns\/([^/]+)/)![1],action=url.split('/authority/')[1],body=init?.body?JSON.parse(String(init.body)):{};
        if(action==='work/begin') { active.add(campaign); categories.push(body.category); }
        if(action==='work/end') { active.delete(campaign); ended.push(campaign); }
        return { ok:true,json:async()=>action==='work/begin'?{ token:campaign+'-work' }:{ phase:'open',epoch:0,token:null,required:[],acknowledged:[] } };
    }));
    const client=await import('../campaignSession'); client.enableCampaignSessions({ drain:async()=>{},revoke:vi.fn() });
    await expect(client.runCampaignSwitch(['old','new','old'],async()=>{
        expect([...active].sort()).toEqual(['new','old']); await Promise.resolve(); throw new Error('hydrate-failed');
    })).rejects.toThrow('hydrate-failed');
    expect(categories).toEqual(['campaign-switch','campaign-switch']); expect(active.size).toBe(0); expect(ended.sort()).toEqual(['new','old']);
});
it('blocks switching into a frozen target before callbacks and releases any already admitted source lease',async()=>{
    vi.useFakeTimers(); const ended:string[]=[];
    vi.stubGlobal('fetch',vi.fn(async(url:string)=>{
        const campaign=url.match(/campaigns\/([^/]+)/)![1],action=url.split('/authority/')[1];
        if(action==='work/end') ended.push(campaign);
        return { ok:true,json:async()=>action==='work/begin'?{ token:'source-work' }:{ phase:campaign==='z-new'?'frozen':'open',epoch:0,token:null,required:[],acknowledged:[] } };
    }));
    const client=await import('../campaignSession'); client.enableCampaignSessions({ drain:async()=>{},revoke:vi.fn() });
    const callback=vi.fn(async()=>{});
    await expect(client.runCampaignSwitch(['a-old','z-new'],callback)).rejects.toThrow('campaign-frozen'); expect(callback).not.toHaveBeenCalled(); expect(ended).toEqual(['a-old']);
});

it('admits adopted archive exports with the renderer epoch and blocks new exports during drain',async()=>{
    vi.useFakeTimers();
    let phase='open',session=''; const exports:RequestInit[]=[];
    vi.stubGlobal('fetch',vi.fn(async(url:string,init?:RequestInit)=>{
        if(url.endsWith('/authority/session')) session=JSON.parse(String(init?.body)).session;
        if(url.endsWith('/archive/open')) exports.push(init!);
        return { ok:true,headers:{ get:()=>null },json:async()=>({ phase,epoch:3,token:phase==='open'?null:'frozen',required:phase==='open'?[]:[session],acknowledged:[] }) };
    }));
    const client=await import('../campaignSession'),transport=await import('../campaignStateTransport');
    client.enableCampaignSessions({ drain:async()=>{},revoke:vi.fn() });
    await client.registerCampaignSession('one');
    transport.rememberStateSaveToken('one',{ format:'canonical-state-save-token-v1',campaignId:'canonical',storage:{ incarnation:'incarnation',generation:'generation',nonce:'nonce' },head:'head',coreVersion:'core',draftVersion:'draft',stateVersion:'state' });
    await transport.campaignResourceRequest('one','/api/campaigns/one/archive/open');
    expect(exports).toHaveLength(1); expect(exports[0].method).toBeUndefined();
    expect(new Headers(exports[0].headers).get('X-Campaign-Writer-Epoch')).toBe('3');
    expect(new Headers(exports[0].headers).get('X-Campaign-Session')).toBe(session);
    phase='draining'; await vi.advanceTimersByTimeAsync(500);
    await expect(transport.campaignResourceRequest('one','/api/campaigns/one/archive/open')).rejects.toThrow('campaign-draining');
    expect(exports).toHaveLength(1);
});

it('registers two renderers, drains each without accepting, and fences subsequent generation', async () => {
    vi.useFakeTimers();
    let fence = { phase: 'open', epoch: 0, token: null as string | null, required: [] as string[], acknowledged: [] as string[] };
    const registered: string[] = [], calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
        const action = url.split('/authority/')[1]; calls.push(action);
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        if (action === 'session') registered.push(body.session);
        if (action === 'freeze/acknowledge') fence = { ...fence, acknowledged: [...fence.acknowledged, body.session] };
        return { ok: true, json: async () => action === 'work/begin' ? { token: 'work-one' } : structuredClone(fence) };
    }));
    const first = await import('../campaignSession');
    const drainOne = vi.fn(async () => {}), revokeOne = vi.fn();
    first.enableCampaignSessions({ drain: drainOne, revoke: revokeOne });
    await Promise.all([first.registerCampaignSession('one'), first.registerCampaignSession('one')]);
    expect(registered).toHaveLength(1);
    const end = await first.beginCampaignGeneration('one');
    expect(calls).toContain('work/begin');
    await end(); expect(calls).toContain('work/end');
    vi.resetModules();
    const second = await import('../campaignSession');
    const drainTwo = vi.fn(async () => {});
    second.enableCampaignSessions({ drain: drainTwo, revoke: vi.fn() });
    await second.registerCampaignSession('one');
    expect(new Set(registered).size).toBe(2);
    fence = { phase: 'draining', epoch: 1, token: 'freeze-one', required: registered, acknowledged: [] };
    await vi.advanceTimersByTimeAsync(500);
    expect(drainOne).toHaveBeenCalledOnce(); expect(drainTwo).toHaveBeenCalledOnce();
    expect(revokeOne).toHaveBeenCalledWith('one');
    expect(fence.acknowledged.sort()).toEqual([...registered].sort());
    await expect(first.beginCampaignGeneration('one')).rejects.toThrow('campaign-frozen');
    expect(calls.filter(action => action === 'work/begin')).toHaveLength(1);
    expect(calls.some(action => /acceptance|lifecycle/.test(action))).toBe(false);
});

it('does not acknowledge a failed drain or admit work when the fence cannot be read', async () => {
    vi.useFakeTimers();
    let draining = false, unavailable = false;
    const actions: string[] = [];
    let sessionId: string;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
        const action = url.split('/authority/')[1]; actions.push(action);
        if (unavailable) throw new Error('fence-unavailable');
        if (action === 'session') sessionId = JSON.parse(String(init?.body)).session;
        return { ok: true, json: async () => ({ phase: draining ? 'draining' : 'open', epoch: 1, token: 'freeze', required: [sessionId], acknowledged: [] }) };
    }));
    const client = await import('../campaignSession');
    client.enableCampaignSessions({ drain: async () => { throw new Error('save-failed'); }, revoke: vi.fn() });
    await client.registerCampaignSession('one');
    draining = true;
    await vi.advanceTimersByTimeAsync(500);
    expect(actions).not.toContain('freeze/acknowledge');
    expect(() => client.campaignSessionHeaders('one')).toThrow('save-failed');
    unavailable = true;
    await expect(client.beginCampaignGeneration('one')).rejects.toThrow('fence-unavailable');
    expect(actions).not.toContain('work/begin');
});
it('allows only pre-freeze queued saves to use the renderer drain permission', async () => {
    vi.useFakeTimers();
    let phase='open',sessionId='',release!: () => void;
    const requests: RequestInit[]=[];
    vi.stubGlobal('fetch',vi.fn(async(url: string,init?: RequestInit)=>{
        const action=url.split('/authority/')[1];
        if(action==='session') sessionId=JSON.parse(String(init?.body)).session;
        if(!action && init?.method) requests.push(init);
        return { ok:true,headers:{ get:()=>null },json:async()=>({ phase,epoch:phase==='open'?0:1,token:'freeze-one',required:[sessionId],acknowledged:[] }) };
    }));
    const client=await import('../campaignSession'),transport=await import('../campaignStateTransport');
    const drain=new Promise<void>(resolve=>{ release=resolve; });
    client.enableCampaignSessions({ drain:()=>drain,revoke:vi.fn() });
    await client.registerCampaignSession('one');
    transport.rememberStateSaveToken('one',{ format:'legacy-state-save-token-v1',campaignInstance:'source',head:'head',draftVersion:'draft',stateVersion:'state',storageToken:'storage' });
    const queued=transport.captureQueuedStateSaveToken('one');
    phase='draining'; await vi.advanceTimersByTimeAsync(500);
    await expect(transport.putCampaignState('one',{ context:{},messages:[] })).rejects.toThrow('campaign-draining');
    expect(requests).toHaveLength(0);
    await transport.putCampaignState('one',{ context:{},messages:[] },queued);
    expect(requests).toHaveLength(1);
    expect(new Headers(requests[0].headers).get('X-Campaign-Freeze-Drain')).toBe('freeze-one');
    expect(()=>transport.captureQueuedStateSaveToken('one')).toThrow('campaign-queue-closed');
    release(); await vi.advanceTimersByTimeAsync(0);
});
it('surfaces an adopted authority read failure before callers can substitute empty legacy data',async()=>{
    vi.stubGlobal('fetch',vi.fn(async()=>({ status:409,ok:false,json:async()=>({ code:'adopted-db-missing' }) })));
    const transport=await import('../campaignStateTransport');
    await expect(transport.campaignResourceRequest('one','/api/campaigns/one/state')).rejects.toThrow('adopted-db-missing');
});

it('holds optional work through async completion and rejects queued work from an earlier epoch', async () => {
    vi.useFakeTimers();
    let epoch = 0, release!: () => void, queued!: () => void, began!: () => void;
    const categories: string[] = [], ended: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
        const action = url.split('/authority/')[1], body = init?.body ? JSON.parse(String(init.body)) : {};
        if (action === 'work/begin') categories.push(body.category);
        if (action === 'work/end') ended.push(body.token);
        return { ok: true, json: async () => action === 'work/begin' ? { token: `optional-${categories.length}` } : { phase: 'open', epoch, token: null, required: [], acknowledged: [] } };
    }));
    const client = await import('../campaignSession'); client.enableCampaignSessions({ drain: async () => {}, revoke: vi.fn() });
    await client.registerCampaignSession('one');
    const ready = new Promise<void>(resolve => { began = resolve; }), wait = new Promise<void>(resolve => { release = resolve; });
    const first = client.runCampaignOptionalWork('one', async assertCurrent => { assertCurrent(); began(); await wait; });
    await ready;
    let drained = false; const draining = client.drainCampaignGenerations('one').then(() => { drained = true; });
    await Promise.resolve(); expect(drained).toBe(false); expect(ended).toEqual([]);
    release(); await first; await draining; expect(drained).toBe(true);
    const queueReady = new Promise<void>(resolve => { began = resolve; });
    const second = client.runCampaignOptionalWork('one', assertCurrent => new Promise<void>((resolve, reject) => {
        queued = () => { try { assertCurrent(); resolve(); } catch (error) { reject(error); } }; began();
    }));
    await queueReady;
    // Freeze/cancel rotates the epoch even when the renderer only observes open again.
    epoch = 2; await client.assertCampaignOpen('one'); queued();
    await expect(second).rejects.toThrow('stale-campaign-writer');
    expect(categories).toEqual(['optional-writer', 'optional-writer']); expect(ended).toEqual(['optional-1', 'optional-2']);
});
it('rejects optional work scheduled during drain before dispatch or host admission', async () => {
    vi.useFakeTimers(); let phase = 'open'; const actions: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
        const action = url.split('/authority/')[1]; actions.push(action);
        return { ok: true, json: async () => ({ phase, epoch: phase === 'open' ? 0 : 1, token: null, required: [], acknowledged: [] }) };
    }));
    const client = await import('../campaignSession'); client.enableCampaignSessions({ drain: async () => {}, revoke: vi.fn() });
    await client.registerCampaignSession('one'); phase = 'draining'; await vi.advanceTimersByTimeAsync(500);
    const dispatch = vi.fn(async () => {});
    await expect(client.runCampaignOptionalWork('one', dispatch)).rejects.toThrow('campaign-queue-closed');
    expect(dispatch).not.toHaveBeenCalled(); expect(actions).not.toContain('work/begin');
});

it('re-registers the same renderer session when the host boot changes before acknowledging a resumed freeze',async()=>{
    vi.useFakeTimers(); let boot='first',sessionId='',phase='open',token='initial'; const registrations:string[]=[],acknowledged:string[]=[];
    vi.stubGlobal('fetch',vi.fn(async(url:string,init?:RequestInit)=>{
        const action=url.split('/authority/')[1],body=init?.body?JSON.parse(String(init.body)):{};
        if(action==='session') { sessionId=body.session; registrations.push(sessionId); }
        if(action==='freeze/acknowledge') acknowledged.push(body.token);
        return { ok:true,json:async()=>({ serverBoot:boot,phase,epoch:phase==='open'?0:1,token,required:[sessionId],acknowledged:acknowledged.length?[sessionId]:[] }) };
    }));
    const client=await import('../campaignSession'),drain=vi.fn(async()=>{}); client.enableCampaignSessions({ drain,revoke:vi.fn() }); await client.registerCampaignSession('one');
    boot='restarted'; phase='draining'; token='resumed'; await vi.advanceTimersByTimeAsync(500);
    expect(registrations).toEqual([sessionId,sessionId]); expect(drain).toHaveBeenCalledOnce(); expect(acknowledged).toEqual(['resumed']);
});

it('keeps a restarted freeze closed until explicit host resume without falsely acknowledging lost memory',async()=>{
    vi.useFakeTimers(); let resumeRequired=false; const actions:string[]=[];
    vi.stubGlobal('fetch',vi.fn(async(url:string)=>{ actions.push(url.split('/authority/')[1]); return { ok:true,json:async()=>({ phase:resumeRequired?'draining':'open',epoch:1,token:'old-freeze',required:[],acknowledged:[],serverBoot:'boot',resumeRequired }) }; }));
    const client=await import('../campaignSession'),drain=vi.fn(async()=>{}),revoke=vi.fn();client.enableCampaignSessions({ drain,revoke }); await client.registerCampaignSession('one'); resumeRequired=true;
    await vi.advanceTimersByTimeAsync(500); expect(drain).not.toHaveBeenCalled(); expect(revoke).toHaveBeenCalledWith('one'); expect(actions).not.toContain('freeze/acknowledge');
    await expect(client.assertCampaignOpen('one')).rejects.toThrow('freeze-resume-required');
});

it('retries drain after an early acknowledgement is denied for an active host switch lease',async()=>{
    vi.useFakeTimers(); let phase='open',session='',attempts=0;
    vi.stubGlobal('fetch',vi.fn(async(url:string,init?:RequestInit)=>{
        const action=url.split('/authority/')[1],body=init?.body?JSON.parse(String(init.body)):{};
        if(action==='session') session=body.session;
        if(action==='freeze/acknowledge' && ++attempts===1) return { ok:false,json:async()=>({ code:'campaign-session-work-active' }) };
        return { ok:true,json:async()=>({ phase,epoch:1,token:'freeze',required:[session],acknowledged:attempts>1?[session]:[] }) };
    }));
    const client=await import('../campaignSession'),drain=vi.fn(async()=>{});client.enableCampaignSessions({ drain,revoke:vi.fn() });await client.registerCampaignSession('one');phase='draining';
    await vi.advanceTimersByTimeAsync(500);expect(attempts).toBe(1);await vi.advanceTimersByTimeAsync(500);expect(attempts).toBe(2);expect(drain).toHaveBeenCalledTimes(2);
});
it('retries a lost work-end response before permitting drain acknowledgement',async()=>{
    vi.useFakeTimers();let phase='open',session='',ends=0;const actions:string[]=[];
    vi.stubGlobal('fetch',vi.fn(async(url:string,init?:RequestInit)=>{
        const action=url.split('/authority/')[1],body=init?.body?JSON.parse(String(init.body)):{};actions.push(action);
        if(action==='session')session=body.session;if(action==='work/end' && ++ends===1)throw new Error('work-end-response-lost');
        return { ok:true,json:async()=>action==='work/begin'?{ token:'work' }:{ phase,serverBoot:'boot',epoch:phase==='open'?0:1,token:'freeze',required:[session],acknowledged:[] } };
    }));
    const client=await import('../campaignSession');client.enableCampaignSessions({ drain:async()=>{},revoke:vi.fn() });await client.registerCampaignSession('one');const end=await client.beginCampaignGeneration('one');await expect(end()).rejects.toThrow('work-end-response-lost');phase='draining';
    await vi.advanceTimersByTimeAsync(500);expect(ends).toBe(2);expect(actions.indexOf('freeze/acknowledge')).toBeGreaterThan(actions.lastIndexOf('work/end'));
});
