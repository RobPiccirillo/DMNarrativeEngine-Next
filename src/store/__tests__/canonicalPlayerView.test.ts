import { afterEach,beforeEach,expect,it,vi } from 'vitest';
import { useAppStore } from '../useAppStore';
import { rememberStateSaveToken,putCampaignState } from '../campaignStateTransport';
import { DEFAULT_CHARACTER_PROFILE } from '../../types';
import type { PlayerCharacter } from '../../types';

const original=useAppStore.getState();
beforeEach(()=>{
    vi.useFakeTimers();
    const player={ id:'player',name:'Player' } as PlayerCharacter,profile={ ...DEFAULT_CHARACTER_PROFILE,name:'Player',hp:{ current:8,max:10 } };
    useAppStore.setState({ activeCampaignId:'pc-editor',context:{ ...original.context,playerCharacter:player,characterProfileData:profile },playerCharacter:player,characterProfileData:profile });
    rememberStateSaveToken('pc-editor',{ format:'canonical-state-save-token-v1',campaignId:'canonical',storage:{ incarnation:'i',generation:'g',nonce:'n' },head:'head',draftVersion:'draft',stateVersion:'state',coreVersion:'core' });
});
afterEach(()=>{ vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); useAppStore.setState(original,true); });

it('sends one consistent identity after manual renames in either player editor',async()=>{
    useAppStore.getState().updatePlayerCharacter({ name:'Renamed' });
    expect(useAppStore.getState().context.characterProfileData?.name).toBe('Renamed');
    expect(useAppStore.getState().characterProfileData.name).toBe('Renamed');
    useAppStore.getState().setCharacterProfileData({ ...useAppStore.getState().characterProfileData,name:'Sheet name' });
    expect(useAppStore.getState().playerCharacter?.name).toBe('Sheet name');
    expect(useAppStore.getState().context.playerCharacter?.name).toBe('Sheet name');
    const fetch=vi.fn(async()=>({ ok:true,headers:{ get:()=>null },json:async()=>({ ok:true }) })); vi.stubGlobal('fetch',fetch);
    await putCampaignState('pc-editor',{ context:useAppStore.getState().context,messages:[] });
    const body=JSON.parse(String((fetch.mock.calls[0] as unknown as [string,RequestInit])[1].body));
    expect(body.state.context.playerCharacter.name).toBe('Sheet name'); expect(body.state.context.characterProfileData.name).toBe('Sheet name');
    expect(body.state.context.characterProfileData.hp).toEqual({ current:8,max:10 });
});

it('covers whole-character and context editors, rejecting conflicting intent before any local mutation',()=>{
    useAppStore.getState().setPlayerCharacter({ ...useAppStore.getState().playerCharacter!,name:'Imported name' });
    expect(useAppStore.getState().characterProfileData.name).toBe('Imported name');
    useAppStore.getState().updateContext({ characterProfileData:{ ...useAppStore.getState().characterProfileData,name:'Context name' } });
    const state=useAppStore.getState(); expect(state.playerCharacter?.name).toBe('Context name');
    expect(()=>state.updateContext({ playerCharacter:{ ...state.playerCharacter!,name:'First' },characterProfileData:{ ...state.characterProfileData,name:'Second' } })).toThrow('conflicting-player-name-mirror');
    expect(useAppStore.getState().context).toBe(state.context);
});

it('keeps the existing unswitched legacy editor behavior',()=>{
    useAppStore.setState({ activeCampaignId:'never-converted-player-editor' });
    useAppStore.getState().updatePlayerCharacter({ name:'Legacy name' });
    expect(useAppStore.getState().playerCharacter?.name).toBe('Legacy name'); expect(useAppStore.getState().characterProfileData.name).toBe('Player');
});
it('preserves adopted item values during unrelated context edits and keeps the inventory mirror current',()=>{
    const item={ id:'item',name:'Exact item',qty:1,locationTag:'chest',equipped:true };
    useAppStore.setState({ context:{ ...useAppStore.getState().context,inventoryItems:[item] },inventoryItems:[item] });
    useAppStore.getState().updateContext({ worldDay:2 });
    expect(useAppStore.getState().context.inventoryItems).toEqual([item]); expect(useAppStore.getState().inventoryItems).toEqual([item]);
});
