import { afterEach,it,expect,vi } from 'vitest';
import type { Campaign } from '../../types';

afterEach(()=>{ vi.unstubAllGlobals(); vi.resetModules(); });
const campaign:Campaign={ id:'new-campaign',name:'New campaign',coverImage:'',createdAt:1,lastPlayedAt:1 };
const response=(value:unknown,status=200,token?:unknown)=>new Response(JSON.stringify(value),{ status,headers:{ 'Content-Type':'application/json',...(token?{ 'X-Phase3-State-Token':encodeURIComponent(JSON.stringify(token)) }:{}) } });
it('obtains the direct SQL identity and storage token before any metadata or initialization write',async()=>{
    const token={ format:'canonical-state-save-token-v1',campaignId:'canonical',storage:{ incarnation:'instance',generation:'generation',nonce:'nonce' },head:'head',coreVersion:'core',draftVersion:'draft',stateVersion:'state' };
    const fetch=vi.fn().mockResolvedValueOnce(response({ newEmptyInitialization:true })).mockResolvedValueOnce(response({ stage:'ready',authority:{ selection:'sqlite' } })).mockResolvedValueOnce(response({ context:{},messages:[],condenser:null },200,token)).mockResolvedValueOnce(response({ ok:true }));
    vi.stubGlobal('fetch',fetch);
    const { createCampaign }=await import('../campaignStore');
    expect(await createCampaign(campaign,'operation')).toEqual({ canonical:true });
    expect(fetch.mock.calls.map(([url])=>String(url))).toEqual(expect.arrayContaining([expect.stringMatching(/authority\/capabilities$/),expect.stringMatching(/authority\/new-empty$/),expect.stringMatching(/new-campaign\/state$/)]));
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ requestId:'operation',name:campaign.name });
    expect(fetch.mock.calls[3][1].method).toBe('PUT');
    expect(JSON.parse(decodeURIComponent(new Headers(fetch.mock.calls[3][1].headers).get('X-Phase3-State-Token')!))).toEqual(token);
    expect(fetch.mock.calls.some(([url,init])=>String(url).endsWith('/state') && init?.method==='PUT')).toBe(false);
});
it('uses legacy creation when the host explicitly reports that direct initialization is disabled',async()=>{
    const fetch=vi.fn().mockResolvedValueOnce(response({ newEmptyInitialization:false })).mockResolvedValueOnce(response({ ok:true })); vi.stubGlobal('fetch',fetch);
    const { createCampaign }=await import('../campaignStore'); expect(await createCampaign(campaign,'operation')).toEqual({ canonical:false });
    expect(fetch).toHaveBeenCalledTimes(2); expect(fetch.mock.calls[1][1].method).toBe('PUT');
});
it('surfaces a failed SQL initialization without a legacy creation fallback',async()=>{
    const fetch=vi.fn().mockResolvedValueOnce(response({ newEmptyInitialization:true })).mockResolvedValueOnce(response({ code:'new-empty-conflicting-storage-incarnation' },409)); vi.stubGlobal('fetch',fetch);
    const { createCampaign }=await import('../campaignStore'); await expect(createCampaign(campaign,'operation')).rejects.toThrow('new-empty-conflicting-storage-incarnation');
    expect(fetch).toHaveBeenCalledTimes(2);
});
