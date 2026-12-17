import { it,expect } from 'vitest';
import { mkdirSync,readFileSync,writeFileSync } from 'node:fs';
import { liveInputs,liveScenario,validateSmokeConfig } from './fixtures/liveSmoke';
import { runNarratorSmoke } from './support/phase4cScenario';
import { measurements } from './support/observe';
import { hash } from './support/artifacts';
// @ts-expect-error Node-only source evidence utility.
import { implementationDigest } from '../../../scripts/phase4/completion-evidence.mjs';

it('compares fresh seven-turn native control and narrator overlay after the deterministic gate',async()=>{
    if(process.env.EVAL_LIVE_OPT_IN!=='1' || !process.env.EVAL_LIVE_CONFIG) throw new Error('Explicit Phase 4C live config required');
    const gate=JSON.parse(readFileSync('docs/eval/phase-4c/validation.json','utf8'));
    const sourceDigest=implementationDigest();
    if(gate.sourceDigest!==sourceDigest || gate.deterministicStatus!=='PASS') throw new Error('Phase 4C deterministic validation must pass on this source first');
    const config:unknown=JSON.parse(readFileSync(process.env.EVAL_LIVE_CONFIG,'utf8')); validateSmokeConfig(config);
    if(config.runKind==='populated') throw new Error('Phase 4C requires the seven reference primary inputs');
    const directory='.eval-output/phase4c-live'; mkdirSync(directory,{recursive:true});
    const identity={sourceDigest,configHash:hash(JSON.stringify(config)),scriptHash:hash(JSON.stringify(liveInputs)),environment:config.environment,inferenceProfileId:config.inferenceProfileId ?? 'current',apiFormat:config.provider.apiFormat,think:config.provider.think,fixture:{campaign:'fresh-disposable-converted',vectors:false,backgroundModels:false,syntheticCampaignApi:false}};
    const runs=[];
    try {
        for(const overlay of [false,true]) {
            const label=overlay?'overlay':'control',timings:Parameters<NonNullable<import('./support/runScenario').RunOptions['afterTurn']>>[0][]=[];
            const result=await runNarratorSmoke(liveScenario(config),{inferenceProfileId:config.inferenceProfileId,utilityAvailable:false,
                live:{provider:{...config.provider,contextWindow:config.environment.contextWindow,maxOutputTokens:config.environment.outputLimit},sampling:config.environment.sampling,...config.ceilings},
                afterTurn:turn=>{timings.push(turn);writeFileSync(`${directory}/${label}-progress.json`,JSON.stringify({identity,timings},null,2)+'\n');},
                captureCalls:(calls,windows)=>writeFileSync(`${directory}/${label}-calls.json`,JSON.stringify(calls.map(call=>({...call,measurements:call.attempts.map((_,index)=>measurements(windows.get(call)![index]))})),null,2)+'\n'),
            },overlay);
            expect(result.nativeAcceptances.every(row=>row.acceptedHash===row.reopenHash)).toBe(true);
            const turns=result.nativeAcceptances.map((row,index)=>({ordinal:index+1,...row,attempts:result.calls[index].attempts.length,...measurements(result.timings.get(result.calls[index])![0]),acceptanceMs:timings[index].commitOnlyMs,endToEndMs:timings[index].commitMs,usage:result.calls[index].attempts[0].usage}));
            const readable=result.outputs.map(row=>`## ${label} turn ${row.ordinal}\n\nPlayer: ${row.input}\n\n${row.text}\n`).join('\n');
            writeFileSync(`${directory}/${label}-readable.md`,readable);
            writeFileSync(`${directory}/${label}-private.json`,JSON.stringify({identity,turns,outputs:result.outputs,bindings:result.bindings,actions:result.actions},null,2)+'\n');
            runs.push({label,turns,bindings:result.bindings,actions:result.actions,readableSha256:hash(readable)});
        }
        expect(implementationDigest()).toBe(sourceDigest);
        const report={format:'phase4c-live-smoke-v1',status:'HUMAN_REVIEW_REQUIRED',...identity,runs,humanObservations:null};
        writeFileSync('docs/eval/phase-4c/live-smoke.json',JSON.stringify(report,null,2)+'\n');
        writeFileSync('docs/eval/phase-4c/live-smoke.md',`# Phase 4C live smoke\n\nFresh control and overlay each completed seven native accepted/reopened turns. Human review is pending.\n\nReview the readable control and overlay outputs in .eval-output/phase4c-live. Record observations of style, scope changes, agency, coherence, repetition and factual-change nonapplication; do not infer these from SQL or call counts.\n`);
    } catch(error) {
        writeFileSync(`${directory}/failure.json`,JSON.stringify({identity,runs,error:error instanceof Error?error.message:'live-smoke-failed'},null,2)+'\n'); throw error;
    }
});
