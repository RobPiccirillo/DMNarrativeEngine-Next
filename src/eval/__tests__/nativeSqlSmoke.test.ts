import { it,expect,vi } from 'vitest';
import { liveScenario } from './fixtures/liveSmoke';
import type { SmokeConfig } from './fixtures/liveSmoke';
import { runNativeScenario } from './support/runNativeScenario';
import { streamResponse } from './support/replayIO';
import { response } from './fixtures/scenarios';
import { installDeterministicMathRandom } from '../../services/turn/__tests__/baseAppGate/deterministicSeams';

it('runs the seven fixed first-party turns through converted SQL acceptance and native reopen with vectors/background models unavailable',async()=>{
    const provider={ endpoint:'http://localhost:12345/v1',modelName:'deterministic-smoke',apiFormat:'openai' as const,contextWindow:8192,maxOutputTokens:512 };
    const config={ inferenceProfileId:'constrained-local-v1',provider,environment:{ contextWindow:8192,outputLimit:512 } } as SmokeConfig;
    const model=vi.fn(async()=>streamResponse(response('Scene #001 | 📍 [Courtyard] | 👥 [Mira]\n\nA deterministic native SQL smoke Story.')));
    vi.stubGlobal('fetch',model);
    const restoreRandom=installDeterministicMathRandom(12345);
    try {
        const result=await runNativeScenario(liveScenario(config),{ inferenceProfileId:'constrained-local-v1',utilityAvailable:false,live:{ provider,sampling:{ temperature:0.7,max_tokens:512 },perCallMs:10000,totalMs:60000 } });
        expect(result.nativeAcceptances).toHaveLength(7); expect(result.calls).toHaveLength(7);
        expect(result.nativeAcceptances.every(row=>row.accepted && row.acceptedHash===row.reopenHash)).toBe(true);
        expect(model).toHaveBeenCalledTimes(7);
        expect(result.result.turns.every(turn=>(turn.state.location as { currentPlaceId?:string }).currentPlaceId==='smoke-courtyard')).toBe(true);
    } finally { restoreRandom(); vi.unstubAllGlobals(); }
},90000);
