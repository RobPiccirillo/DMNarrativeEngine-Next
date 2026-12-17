import { afterEach,it,expect,vi } from 'vitest';
import { useAppStore } from '../../../store/useAppStore';
import { rememberStateSaveToken } from '../../../store/campaignStateTransport';
import type { CanonicalStateSaveToken } from '../../../store/campaignStateTransport';
import { loadNarratorProjection,loadNextNarratorPage } from '../client';
import type { NarratorProjection } from '../../../store/slices/narratorSlice';

const initial=useAppStore.getState();
const storage=(generation='old')=>({campaignId:'campaign',incarnation:'incarnation',generation,nonce:generation});
const view=(version=1,generation='old'):NarratorProjection=>({campaignId:'subject',available:true,source:{owner:'sqlite.narrator',storage:storage(generation)},snapshot:{schemaVersion:1,profile:{id:'profile',version,text:'Profile '+version},directions:[],scopeVersion:1,contentVersion:version}});
function token(generation='old'){rememberStateSaveToken('subject',{format:'canonical-state-save-token-v1',campaignId:'campaign',storage:storage(generation),head:'head',draftVersion:'draft',stateVersion:'state',coreVersion:'core'} as CanonicalStateSaveToken);}
function setup(){useAppStore.setState({activeCampaignId:'subject',narratorProjection:view(),narratorRecords:[],draftLifecycle:null});token();}
function deferred<T>(){let resolve!:(value:T)=>void;const promise=new Promise<T>(done=>{resolve=done;});return {promise,resolve};}
const response=(value:unknown)=>({ok:true,json:async()=>value}) as Response;
afterEach(()=>{rememberStateSaveToken('subject',null);useAppStore.setState(initial,true);vi.unstubAllGlobals();});

it('C2 ignores an older full projection response arriving after a newer refresh',async()=>{
    setup();const old=deferred<Response>();let reads=0;
    vi.stubGlobal('fetch',(url:string)=>String(url).endsWith('/narrator')?(++reads===1?old.promise:Promise.resolve(response(view(3)))):Promise.resolve(response({records:[],next:0})));
    const first=loadNarratorProjection('subject');await loadNarratorProjection('subject');old.resolve(response(view(2)));await first;
    expect(useAppStore.getState().narratorProjection?.snapshot?.contentVersion).toBe(3);
});
it('C2 ignores pre-rotation responses even when their content version is higher',async()=>{
    setup();const old=deferred<Response>();
    vi.stubGlobal('fetch',(url:string)=>String(url).endsWith('/narrator')?old.promise:Promise.resolve(response({records:[],next:0})));
    const first=loadNarratorProjection('subject');token('new');useAppStore.setState({narratorProjection:view(2,'new')});old.resolve(response(view(100)));await first;
    expect(useAppStore.getState().narratorProjection?.source.storage?.generation).toBe('new');
});
it('C2 ignores a request spanning a campaign switch away and back',async()=>{
    setup();const old=deferred<Response>(),current=useAppStore.getState().narratorProjection;
    vi.stubGlobal('fetch',(url:string)=>String(url).endsWith('/narrator')?old.promise:Promise.resolve(response({records:[],next:0})));
    const first=loadNarratorProjection('subject');useAppStore.setState({activeCampaignId:'other'});useAppStore.setState({activeCampaignId:'subject'});old.resolve(response(view(9)));await first;
    expect(useAppStore.getState().narratorProjection).toBe(current);
});
it('C2 ignores an audit page captured before a refreshed consumed projection',async()=>{
    setup();const page=deferred<Response>();vi.stubGlobal('fetch',()=>page.promise);
    const first=loadNextNarratorPage('subject');useAppStore.setState({narratorProjection:view(2),narratorRecords:[]});page.resolve(response({records:[{id:'old',text:'Stale active note',status:'active'}],next:1}));await first;
    expect(useAppStore.getState().narratorRecords).toEqual([]);
});
it('C2 accepts the new generation despite an older generation lifecycle version',async()=>{
    setup();const saveToken={format:'canonical-state-save-token-v1',campaignId:'campaign',storage:storage('old')} as CanonicalStateSaveToken;
    useAppStore.setState({draftLifecycle:{campaignId:'subject',managed:true,status:'ready',saveToken,narratorVersion:{contentVersion:100,scopeVersion:1}},narratorProjection:null});token('new');
    vi.stubGlobal('fetch',(url:string)=>Promise.resolve(response(String(url).endsWith('/narrator')?view(2,'new'):{records:[],next:0})));
    await loadNarratorProjection('subject');expect(useAppStore.getState().narratorProjection?.source.storage?.generation).toBe('new');
});
it('C2 retains the disabled legacy availability projection',async()=>{
    setup();vi.stubGlobal('fetch',()=>Promise.resolve(response({available:false,reason:'canonical-adoption-required',source:{owner:'legacy-runtime'}})));
    await loadNarratorProjection('subject');expect(useAppStore.getState().narratorProjection).toMatchObject({available:false,reason:'canonical-adoption-required'});
});
