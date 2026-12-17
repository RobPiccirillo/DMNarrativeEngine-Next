import { it,expect,vi } from 'vitest';
import { liveScenario } from './fixtures/liveSmoke';
import type { SmokeConfig } from './fixtures/liveSmoke';
import { runNarratorSmoke } from './support/phase4cScenario';
import { streamResponse } from './support/replayIO';
import { response } from './fixtures/scenarios';

it('T5/T9 exercises the separate seven-turn native control/overlay harness without claiming model compliance',async()=>{
    const provider={endpoint:'http://localhost:12345/v1',modelName:'deterministic-smoke',apiFormat:'openai' as const,contextWindow:8192,maxOutputTokens:512};
    const config={inferenceProfileId:'constrained-local-v1',provider,environment:{contextWindow:8192,outputLimit:512}} as SmokeConfig;
    const model=vi.fn(async()=>streamResponse(response('Scene #001 | Courtyard | Mira\n\nRain taps the courtyard stones.'))); vi.stubGlobal('fetch',model);
    try {
        for(const overlay of [false,true]) {
            const result=await runNarratorSmoke(liveScenario(config),{inferenceProfileId:'constrained-local-v1',utilityAvailable:false,live:{provider,sampling:{temperature:0.7,max_tokens:512},perCallMs:10000,totalMs:60000}},overlay);
            expect(result.bindings).toHaveLength(7); expect(result.outputs).toHaveLength(7);
            expect(result.nativeAcceptances.every(row=>row.acceptedHash===row.reopenHash)).toBe(true);
        }
        expect(model).toHaveBeenCalledTimes(14);
    } finally {vi.unstubAllGlobals();}
},180000);
