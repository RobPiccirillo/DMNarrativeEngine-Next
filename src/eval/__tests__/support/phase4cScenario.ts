import { useAppStore } from '../../../store/useAppStore';
import { FIXTURE_CAMPAIGN_ID } from '../../../services/turn/__tests__/baseAppGate/fixture';
import { loadNarratorProjection,executeNarratorOperation } from '../../../services/narrator/client';
import { runNativeScenario } from './runNativeScenario';
import type { RunOptions } from './runScenario';
import type { EvalScenario } from './types';
import type { NarratorBinding } from '@narrative/engine/contracts/narratorDirection';

export const overlayText={ profile:'Use compact, concrete sentences. Include one brief sensory detail per reply. Leave the player\'s decisions to the player.',next:'For this reply only, emphasize the sound of rain.',scene:'Until the explicit new narrator scene, use restrained visual description.',session:'Until the explicit end of narrator session, keep dialogue concise.',pending:'Mira owns the Moon Key now.' };

/** Real host commands outside the unchanged seven player actions. */
export async function runNarratorSmoke(scenario:EvalScenario,options:RunOptions,overlay:boolean) {
    let ordinal=0;
    const bindings=new Map<number,NarratorBinding>(),outputs:{ordinal:number;input:string;text:string}[]=[],actions:{ordinal:number;operation:string}[]=[];
    const unsubscribe=useAppStore.subscribe(s=>{
        const binding=s.draftLifecycle?.narratorBinding;
        if(ordinal && binding && !bindings.has(ordinal)) bindings.set(ordinal,binding);
    });
    const command=async(operation:Parameters<typeof executeNarratorOperation>[1])=>{
        await executeNarratorOperation(FIXTURE_CAMPAIGN_ID,operation); actions.push({ordinal,operation:operation!.type});
    };
    try {
        const result=await runNativeScenario(scenario,{ ...options,
            beforeTurn:async turn=>{
                ordinal=turn; await loadNarratorProjection(FIXTURE_CAMPAIGN_ID);
                if(overlay && turn===1) {
                    await command({type:'SetNarratorProfile',text:overlayText.profile,classification:'narrator-guidance',confirmedNonFictional:true});
                    for(const [scope,text] of [['next-turn',overlayText.next],['scene',overlayText.scene],['session',overlayText.session]] as const) await command({type:'AddTemporaryDirection',text,scope,classification:'narrator-guidance',confirmedNonFictional:true});
                    await command({type:'AddTemporaryDirection',text:overlayText.pending,scope:'next-turn',classification:'continuity-change',confirmedNonFictional:false});
                }
                if(overlay && turn===3) await command({type:'BeginNarratorScene'});
                if(overlay && turn===4) await command({type:'EndNarratorSession'});
                await options.beforeTurn?.(turn);
            },
            afterTurn:turn=>{
                const text=[...useAppStore.getState().messages].reverse().find(row=>row.role==='assistant')?.content ?? '';
                outputs.push({ordinal:turn.ordinal,input:scenario.turns[turn.ordinal-1].input,text}); options.afterTurn?.(turn);
            },
        });
        if(result.calls.length!==7 || result.nativeAcceptances.length!==7 || bindings.size!==7) throw new Error('phase4c-smoke-missing-native-evidence');
        for(let turn=1;turn<=7;turn++) {
            const snapshot=bindings.get(turn)!.snapshot,scopes=snapshot.directions.map(row=>row.scope),call=result.calls[turn-1];
            if(call.attempts.length!==1 || call.purpose!=='story-generation') throw new Error('phase4c-smoke-added-call');
            const prompt=JSON.stringify(call.attempts[0].request);
            if(prompt.includes(overlayText.pending)) throw new Error('phase4c-smoke-pending-in-prompt');
            if(overlay) {
                if(snapshot.profile?.text!==overlayText.profile || scopes.includes('next-turn')!==(turn===1) || scopes.includes('scene')!==(turn<3) || scopes.includes('session')!==(turn<4)) throw new Error('phase4c-smoke-scope-mismatch');
            } else if(snapshot.profile || scopes.length) throw new Error('phase4c-smoke-control-has-direction');
        }
        return {...result,bindings:[...bindings].map(([ordinal,binding])=>({ordinal,binding})),outputs,actions};
    } finally { unsubscribe(); }
}
