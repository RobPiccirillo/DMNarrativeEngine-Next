import { it,expect } from 'vitest';
import { mkdirSync,readFileSync,writeFileSync } from 'node:fs';
import { liveInputs,liveScenario,validateSmokeConfig } from './fixtures/liveSmoke';
import { runNativeScenario } from './support/runNativeScenario';
import { measurements } from './support/observe';
import { hash } from './support/artifacts';
import type { ModelCall } from './support/types';
// @ts-expect-error Node-only evidence utility has no frontend declaration.
import { implementationDigest } from '../../../scripts/phase4/completion-evidence.mjs';

it('runs the seven reference local-model inputs through actual converted SQLite acceptance and reopen',async()=>{
    if(process.env.EVAL_LIVE_OPT_IN!=='1' || !process.env.EVAL_LIVE_CONFIG) throw new Error('Explicit eval:live config required');
    const config:unknown=JSON.parse(readFileSync(process.env.EVAL_LIVE_CONFIG,'utf8')); validateSmokeConfig(config);
    if(config.runKind==='populated') throw new Error('Phase 4 requires the seven original primary inputs');
    const directory='.eval-output/phase4-live',sourceDigest=implementationDigest(),timings:Parameters<NonNullable<import('./support/runScenario').RunOptions['afterTurn']>>[0][]=[];
    mkdirSync(directory,{ recursive:true }); mkdirSync('.eval-output/phase4',{ recursive:true });
    const identity={ sourceDigest,environment:config.environment,scriptHash:hash(JSON.stringify(liveInputs)),transport:{ apiFormat:config.provider.apiFormat ?? 'openai',think:config.provider.think ?? null },fixture:{ campaign:'disposable-converted',inventory:'two-authored-structured-items',mods:[],vectors:false,backgroundModels:false,syntheticCampaignApi:false } };
    writeFileSync(directory+'/manifest.json',JSON.stringify(identity,null,2)+'\n');
    const observations=config.observations ?? { coherence:'not_reviewed',correctionRetention:'not_reviewed',secretHandling:'not_reviewed',repetition:'not_reviewed',agency:'not_reviewed' };
    let capturedCalls:unknown[]=[];
    try {
        const result=await runNativeScenario(liveScenario(config),{ inferenceProfileId:config.inferenceProfileId,utilityAvailable:false,
            live:{ provider:{ ...config.provider,contextWindow:config.environment.contextWindow,maxOutputTokens:config.environment.outputLimit },sampling:config.environment.sampling,...config.ceilings },
            afterTurn:turn=>{ timings.push(turn); writeFileSync(directory+'/progress.json',JSON.stringify({ identity,timings },null,2)+'\n'); },
            captureCalls:(calls:ModelCall[],windows)=>{ capturedCalls=calls.map(call=>({ ...call,attempts:call.attempts.map((attempt,index)=>({ ...attempt,...measurements(windows.get(call)![index]) })) })); writeFileSync(directory+'/calls.json',JSON.stringify(capturedCalls,null,2)+'\n'); },
        });
        expect(result.nativeAcceptances).toHaveLength(7); expect(result.calls).toHaveLength(7);
        expect(implementationDigest()).toBe(sourceDigest);
        const turns=result.nativeAcceptances.map((row,index)=>{
            const call=result.calls[index],attempts=result.timings.get(call)!;
            const metric=measurements(attempts[0]);
            return { ordinal:index+1,...row,attempts:call.attempts.length,queueWaitMs:metric.queueWaitMs,ttftMs:metric.ttftMs,commitMs:timings[index].commitOnlyMs,endToEndMs:timings[index].commitMs };
        });
        const report={ format:'phase4-live-smoke-v1',status:'complete',...identity,turns,observations };
        writeFileSync(directory+'/private-result.json',JSON.stringify({ report,result:result.result,calls:result.calls },null,2)+'\n');
        writeFileSync('.eval-output/phase4/live-smoke.json',JSON.stringify(report,null,2)+'\n');
    } catch(error) {
        writeFileSync(directory+'/failure.json',JSON.stringify({ status:'incomplete',identity,timings,calls:capturedCalls,observations,error:error instanceof Error?error.message:'native-live-smoke-failed' },null,2)+'\n');
        throw error;
    }
});
