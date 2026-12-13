import { expect,it,vi } from 'vitest';
import { runAgencyTick } from './agencyEngine';
import type { TurnState,TurnCallbacks } from '../../turn/turnOrchestrator';
import type { NPCEntry,CoreControlSnapshot } from '../../../types';

const actor={ id:'controlled',name:'Controlled',condition:'healthy',wants:{ short:[],medium:[],long:'A user-owned goal' } } as unknown as NPCEntry;
function snapshot(controller:'human'|'engine'|'none'):CoreControlSnapshot {
    return { controllers:{ controlled:{ entity:'canonical-actor',controller,primaryPc:false,version:1 } },source:{ owner:'sqlite.identity',formatEpoch:2,storage:{ campaignId:'campaign',incarnation:'i',generation:'g',nonce:'n' },version:'snapshot' } };
}
it.each(['human','none'] as const)('does not run autonomous goals or timeskip work for a %s-controlled actor',controller=>{
    const updateContext=vi.fn(),updateNPC=vi.fn();
    runAgencyTick({ coreControl:snapshot(controller) } as TurnState,{ updateContext,updateNPC } as unknown as TurnCallbacks,[actor],'three weeks pass');
    expect(updateContext).not.toHaveBeenCalled(); expect(updateNPC).not.toHaveBeenCalled();
});
it('blocks missing canonical control without guessing engine ownership',()=>{
    const controls=snapshot('human');controls.controllers={};
    expect(()=>runAgencyTick({ coreControl:controls } as TurnState,{} as TurnCallbacks,[actor],'')).toThrow('missing-canonical-npc-control');
});
it('retains the existing heartbeat path for an engine-controlled actor',()=>{
    const updateContext=vi.fn(),state={ coreControl:snapshot('engine'),settings:{ aiTier:'max' },context:{ agencyHeartbeatDC:99 },effectAdapter:{ recorded:{ randomFor:()=>()=>0 } } } as unknown as TurnState;
    runAgencyTick(state,{ updateContext } as unknown as TurnCallbacks,[actor],'An ordinary moment.');
    expect(updateContext).toHaveBeenCalledTimes(1);
});
