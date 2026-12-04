import { afterEach,beforeEach,it,expect,vi } from 'vitest';

const lifecycle=vi.hoisted(()=>({ prepare:vi.fn() }));
vi.mock('../campaignSession',async importOriginal=>({ ...await importOriginal<typeof import('../campaignSession')>(),prepareCampaignLifecycleFreeze:lifecycle.prepare }));
beforeEach(()=>lifecycle.prepare.mockReset().mockResolvedValue({ token:'freeze',sessionId:'renderer' }));
afterEach(()=>{ vi.unstubAllGlobals(); vi.resetModules(); });
const storage={ campaignId:'canonical',adoptionDigest:'adoption',incarnation:'instance',generation:'generation',nonce:'nonce' };
const nextStorage={ ...storage,generation:'restored',nonce:'restored-nonce' };
const response=(value:unknown,status=200)=>new Response(JSON.stringify(value),{ status,headers:{ 'Content-Type':'application/json' } });

function transport({ lost=false,interrupted=false,changed=false,unrelated=false }={}) {
    let record:Record<string,unknown>|undefined; const commits:Record<string,unknown>[]=[],resumes:Record<string,unknown>[]=[],seals:unknown[]=[];
    const fetch=vi.fn(async(url:string,init?:RequestInit)=>{
        if(url.includes('/restore/status?')) return record?response(record):response({ code:'unknown-restore-operation' },409);
        if(url.endsWith('/authority/status')) return response({ selection:'sqlite',gate:'ready',storage:record?.stage==='ready'?(unrelated?{ ...nextStorage,incarnation:'replacement' }:nextStorage):(changed?{ ...storage,nonce:'changed' }:storage) });
        if(url.endsWith('/authority/freeze')) return response({ phase:'draining',token:'freeze' });
        if(url.endsWith('/authority/freeze/seal')) { seals.push(JSON.parse(String(init?.body))); return response({ phase:'frozen' }); }
        if(url.endsWith('/backups/123/restore')) {
            const body=JSON.parse(String(init?.body)); commits.push(body); record={ ...body,timestamp:'123',nextStorage,stage:interrupted?'open-readiness':'ready' };
            if(lost || interrupted) throw new Error('response-lost'); return response({ ok:true,operation:record });
        }
        if(url.endsWith('/authority/restore/resume')) {
            const body=JSON.parse(String(init?.body)); resumes.push(body); record={ ...record,...body,timestamp:'123',stage:'ready' }; return response(record);
        }
        throw new Error('unexpected-request:'+url);
    }); vi.stubGlobal('fetch',fetch); return { fetch,commits,resumes,seals };
}
it('drains all renderers, seals, and invokes native restore with the displayed generation and one stable command',async()=>{
    const t=transport(),{ rememberStateSaveToken,captureStateSaveToken }=await import('../campaignStateTransport');
    rememberStateSaveToken('campaign',{ format:'canonical-state-save-token-v1',campaignId:storage.campaignId,storage,head:'head',draftVersion:'draft',stateVersion:'state',coreVersion:'core' });
    const { restoreBackup }=await import('../campaignStore');
    expect(await restoreBackup('campaign',123,storage)).toBe(true);
    expect(t.commits).toEqual([{ requestId:expect.any(String),freezeToken:'freeze',storage }]); expect(t.seals).toEqual([{ token:'freeze' }]);
    expect(lifecycle.prepare).toHaveBeenCalledWith('campaign',undefined); expect(captureStateSaveToken('campaign')).toBeUndefined();
    expect(t.fetch.mock.calls.some(([url])=>url.endsWith('/backup'))).toBe(false);
});
it('recovers a lost successful response from the exact durable receipt without another restore or drain',async()=>{
    const t=transport({ lost:true }),{ restoreBackup }=await import('../campaignStore');
    await expect(restoreBackup('campaign',123,storage)).rejects.toThrow('response-lost');
    expect(await restoreBackup('campaign',123,storage)).toBe(true);
    expect(t.commits).toHaveLength(1); expect(t.resumes).toHaveLength(0); expect(lifecycle.prepare).toHaveBeenCalledTimes(1);
});
it('resumes an interrupted native operation using its original identity and a renewed renderer freeze',async()=>{
    const t=transport({ interrupted:true }),{ restoreBackup }=await import('../campaignStore');
    await expect(restoreBackup('campaign',123,storage)).rejects.toThrow('response-lost');
    lifecycle.prepare.mockResolvedValue({ token:'renewed',sessionId:'renderer' });
    expect(await restoreBackup('campaign',123,storage)).toBe(true);
    expect(t.commits).toHaveLength(1); expect(t.resumes).toEqual([{ requestId:t.commits[0].requestId,timestamp:123,freezeToken:'renewed',storage }]);
    expect(lifecycle.prepare).toHaveBeenLastCalledWith('campaign','freeze');
});
it('rejects a moved generation before freezing and never uses the old restore transport',async()=>{
    const t=transport({ changed:true }),{ restoreBackup }=await import('../campaignStore');
    await expect(restoreBackup('campaign',123,storage)).rejects.toThrow('restore-storage-currentness-conflict');
    expect(t.commits).toHaveLength(0); expect(lifecycle.prepare).not.toHaveBeenCalled();
});
it('does not install a historical restore result over a later replacement incarnation',async()=>{
    const t=transport({ lost:true,unrelated:true }),{ restoreBackup }=await import('../campaignStore');
    await expect(restoreBackup('campaign',123,storage)).rejects.toThrow('response-lost');
    await expect(restoreBackup('campaign',123,storage)).rejects.toThrow('restore-result-no-longer-current'); expect(t.commits).toHaveLength(1);
});
it('preserves legacy restore behavior for a never-converted campaign',async()=>{
    const fetch=vi.fn().mockResolvedValue(response({ ok:true })); vi.stubGlobal('fetch',fetch);
    const { restoreBackup }=await import('../campaignStore'); expect(await restoreBackup('legacy',123)).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1); expect(fetch.mock.calls[0][0]).toMatch(/\/backups\/123\/restore$/); expect(fetch.mock.calls[0][1]?.body).toBeUndefined();
    expect(lifecycle.prepare).not.toHaveBeenCalled();
});
