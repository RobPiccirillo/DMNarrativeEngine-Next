import { afterEach,beforeEach,it,expect,vi } from 'vitest';
import type { Campaign } from '../../types';

const lifecycle=vi.hoisted(()=>({ prepare:vi.fn(),forget:vi.fn() }));
vi.mock('../campaignSession',async importOriginal=>({ ...await importOriginal<typeof import('../campaignSession')>(),prepareCampaignLifecycleFreeze:lifecycle.prepare,forgetCampaignSession:lifecycle.forget }));
beforeEach(()=>{ lifecycle.prepare.mockReset().mockResolvedValue({ token:'freeze',sessionId:'renderer' }); lifecycle.forget.mockReset(); });
afterEach(()=>{ vi.unstubAllGlobals(); vi.resetModules(); });
const storage={ campaignId:'canonical',adoptionDigest:'adoption',incarnation:'instance',generation:'generation',nonce:'nonce' };
const response=(value:unknown,status=200)=>new Response(JSON.stringify(value),{ status,headers:{ 'Content-Type':'application/json' } });

it('uses native deletion with displayed storage currentness and never issues raw DELETE or a second backup',async()=>{
    const requests:{ requestId:string;freezeToken:string;storage:typeof storage }[]=[];
    const fetch=vi.fn(async(url:string,init?:RequestInit)=>{
        if(url.includes('/delete/status?')) return response({ code:'unknown-delete-operation' },409);
        if(url.endsWith('/authority/capabilities')) return response({ campaignDeletion:true });
        if(url.endsWith('/authority/status')) return response({ adopted:true,storage,stage:'retired' });
        if(url.endsWith('/authority/delete')) { const body=JSON.parse(String(init?.body)); requests.push(body); return response({ ...body,stage:'deleted' }); }
        throw new Error('unexpected-request:'+url);
    }); vi.stubGlobal('fetch',fetch);
    const { rememberStateSaveToken,captureStateSaveToken }=await import('../campaignStateTransport');
    rememberStateSaveToken('campaign',{ format:'canonical-state-save-token-v1',campaignId:storage.campaignId,storage,head:'head',draftVersion:'draft',stateVersion:'state',coreVersion:'core' });
    const { deleteCampaign }=await import('../campaignStore'); await deleteCampaign('campaign',storage); await deleteCampaign('campaign',storage);
    expect(requests).toEqual([{ requestId:expect.any(String),freezeToken:'freeze',storage }]);
    expect(lifecycle.prepare).toHaveBeenCalledTimes(1); expect(lifecycle.forget).toHaveBeenCalledWith('campaign','renderer'); expect(captureStateSaveToken('campaign')).toBeUndefined();
    expect(fetch.mock.calls.some(([url,init])=>init?.method==='DELETE' || url.endsWith('/backup'))).toBe(false);
});

it('recovers a lost successful response from its durable receipt without repeating deletion',async()=>{
    let receipt:unknown; let commits=0;
    vi.stubGlobal('fetch',vi.fn(async(url:string,init?:RequestInit)=>{
        if(url.includes('/delete/status?')) return receipt?response(receipt):response({ code:'unknown-delete-operation' },409);
        if(url.endsWith('/authority/capabilities')) return response({ campaignDeletion:true });
        if(url.endsWith('/authority/status')) return response({ adopted:true,storage,stage:'sqlite' });
        if(url.endsWith('/authority/delete')) { commits++; receipt={ ...JSON.parse(String(init?.body)),stage:'deleted' }; throw new Error('response-lost'); }
        throw new Error('unexpected-request:'+url);
    }));
    const { deleteCampaign }=await import('../campaignStore');
    await expect(deleteCampaign('campaign',storage)).rejects.toThrow('response-lost'); await deleteCampaign('campaign',storage);
    expect(commits).toBe(1); expect(lifecycle.prepare).toHaveBeenCalledTimes(1);
});

it.each(['changed-storage','disabled','shadow'])('blocks %s before renderer freeze and never falls back to raw deletion',async reason=>{
    const fetch=vi.fn(async(url:string)=>{
        if(url.includes('/delete/status?')) return response({ code:'unknown-delete-operation' },409);
        if(url.endsWith('/authority/capabilities')) return response({ campaignDeletion:reason!=='disabled' });
        if(url.endsWith('/authority/status')) return response({ adopted:true,storage:reason==='changed-storage'?{ ...storage,nonce:'new-incarnation' }:storage,stage:reason==='shadow'?'shadow':'sqlite' });
        throw new Error('unexpected-request:'+url);
    }); vi.stubGlobal('fetch',fetch);
    const { deleteCampaign }=await import('../campaignStore'); await expect(deleteCampaign('campaign',storage)).rejects.toThrow();
    expect(lifecycle.prepare).not.toHaveBeenCalled(); expect(fetch.mock.calls.some(([url])=>url.endsWith('/campaigns/campaign'))).toBe(false);
});

it('renews a restarted frozen deletion at release-freeze instead of replaying its obsolete token',async()=>{
    const resumes:Record<string,unknown>[]=[]; lifecycle.prepare.mockResolvedValue({ token:'renewed',sessionId:'renderer' });
    vi.stubGlobal('fetch',vi.fn(async(url:string,init?:RequestInit)=>{
        if(url.includes('/delete/status?')) return response({ requestId:url.split('requestId=')[1],stage:'release-freeze',storage,freezeToken:'old' });
        if(url.endsWith('/authority/capabilities')) return response({ campaignDeletion:true });
        if(url.endsWith('/authority/freeze')) return response({ phase:'frozen',token:'old',resumeRequired:true });
        if(url.endsWith('/authority/delete/resume')) { const body=JSON.parse(String(init?.body)); resumes.push(body); return response({ ...body,stage:'deleted' }); }
        throw new Error('unexpected-request:'+url);
    }));
    const { deleteCampaign }=await import('../campaignStore'); await deleteCampaign('campaign',storage);
    expect(lifecycle.prepare).toHaveBeenCalledWith('campaign','old'); expect(resumes).toEqual([{ requestId:expect.any(String),freezeToken:'renewed',storage }]);
});

it('preserves the existing single legacy delete path when no canonical storage view was supplied',async()=>{
    const fetch=vi.fn().mockResolvedValue(response({ ok:true })); vi.stubGlobal('fetch',fetch);
    const { deleteCampaign }=await import('../campaignStore'); await deleteCampaign('legacy');
    expect(fetch).toHaveBeenCalledTimes(1); expect(fetch.mock.calls[0][1].method).toBe('DELETE'); expect(lifecycle.prepare).not.toHaveBeenCalled();
});

it('does not persist the host currentness view inside campaign metadata',async()=>{
    const fetch=vi.fn().mockResolvedValue(response({ ok:true })); vi.stubGlobal('fetch',fetch);
    const { saveCampaign }=await import('../campaignStore');
    const campaign:Campaign={ id:'campaign',name:'Name',coverImage:'',createdAt:1,lastPlayedAt:2,canonicalStorage:storage }; await saveCampaign(campaign);
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ id:'campaign',name:'Name',coverImage:'',createdAt:1,lastPlayedAt:2 });
});
