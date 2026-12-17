import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync,execFileSync } from 'node:child_process';
import { implementationDigest } from '../phase4/completion-evidence.mjs';
import { deriveNarratorCompletion,remediationEvidence,isRetainedNarratorSmoke } from './completion-evidence.mjs';

const output=path.resolve('.eval-output/phase4c'),retained=path.resolve('docs/eval/phase-4c');
fs.mkdirSync(output,{recursive:true}); fs.mkdirSync(retained,{recursive:true});
const encode=value=>JSON.stringify(value,null,2)+'\n',sha=value=>createHash('sha256').update(value).digest('hex');
const files={
    contracts:'packages/engine/src/contracts/__tests__/narratorDirection.test.ts',
    narrator:'server/__tests__/phase4c/narrator.test.js',binding:'server/__tests__/phase4c/binding.test.js',routes:'server/__tests__/phase4c/routes.test.js',scale:'server/__tests__/phase4c/scale.test.js',
    payload:'src/services/narrator/__tests__/payload.test.ts',mounted:'src/services/narrator/__tests__/mountedFlow.test.tsx',boundary:'src/architecture/__tests__/phase4cBoundary.test.ts',schema:'server/__tests__/phase4/schemaUpgrade.test.js',native:'src/eval/__tests__/phase4cNativeSmoke.test.ts',
    lifecycle:'server/__tests__/phase4c/lifecycle.test.js',projection:'src/services/narrator/__tests__/projection.test.ts',completion:'src/architecture/__tests__/phase4cCompletion.test.ts',
};
const groups={T1:['contracts','narrator','schema','scale'],T2:['narrator','routes'],T3:['binding','mounted','lifecycle'],T4:['narrator','routes','schema','lifecycle','projection'],T5:['payload','mounted','native'],T6:['narrator','binding','routes','lifecycle','completion'],T7:['boundary','payload','narrator','routes','lifecycle'],T8:['mounted','narrator','projection'],T9:['scale','native']};
function command(args,cwd,log) {
    const descriptor=fs.openSync(log,'w');
    try {
        const result=spawnSync(process.execPath,args,{cwd,windowsHide:true,stdio:['ignore',descriptor,descriptor],timeout:1_200_000});
        if(result.error || result.status!==0) throw new Error(`evaluator-test-failed (${result.status}); see ${log}`);
    } finally {fs.closeSync(descriptor);}
}
function run(index) {
    const sourceDigest=implementationDigest(),report=path.join(output,`deterministic-${index}.json`),engineReport=path.join(output,`contracts-${index}.json`);
    const targets=[...new Set(Object.values(files).filter(file=>!file.startsWith('packages/')))];
    command(['node_modules/vitest/vitest.mjs','run',...targets,'--maxWorkers=2','--reporter=json','--outputFile='+report],process.cwd(),path.join(output,`deterministic-${index}.log`));
    command([path.resolve('node_modules/vitest/vitest.mjs'),'run','src/contracts/__tests__/narratorDirection.test.ts','--reporter=json','--outputFile='+engineReport],path.resolve('packages/engine'),path.join(output,`contracts-${index}.log`));
    const suites=[...JSON.parse(fs.readFileSync(report)).testResults,...JSON.parse(fs.readFileSync(engineReport)).testResults];
    const tests=Object.entries(files).map(([id,file])=>{
        const suite=suites.find(row=>row.name.replaceAll('\\','/').endsWith('/'+file));
        if(!suite?.assertionResults.length || suite.assertionResults.some(test=>test.status!=='passed')) throw new Error('missing-or-failed-evidence:'+file);
        return {id,file,sha256:sha(fs.readFileSync(file)),assertions:suite.assertionResults.map(test=>({name:test.fullName,status:test.status})).sort((a,b)=>a.name.localeCompare(b.name))};
    });
    if(remediationEvidence(tests).status!=='PASS') throw new Error('mandatory-remediation-evidence-missing');
    if(implementationDigest()!==sourceDigest) throw new Error('source-changed-during-evaluation');
    const measurements=JSON.parse(fs.readFileSync(path.join(output,'performance-samples.json')));
    fs.writeFileSync(path.join(output,`performance-${index}.json`),encode(measurements));
    const scale=measurements.map(({turns,terminalDirections,activeRows,activeQueries,activeScopeQueries,activeQueryPlan,pendingQueryPlan,snapshotBytes})=>({turns,terminalDirections,activeRows,activeQueries,activeScopeQueries,activeQueryPlan,pendingQueryPlan,snapshotBytes}));
    return {format:'phase4c-narrator-deterministic-v1',sourceDigest,baseCommit:execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),harnessSha256:sha(fs.readFileSync('scripts/phase4c/evaluate-narrator-direction.mjs')),fixtureSha256:sha(fs.readFileSync('server/__tests__/phase4c/bindingFixture.js')),lockfileSha256:sha(fs.readFileSync('package-lock.json')),deterministicStatus:'PASS',tests,groups:Object.entries(groups).map(([id,evidence])=>({id,status:'PASS',evidence})),scale,limits:{activeDirections:8,profileCharacters:2000,directionCharacters:800,guidanceTokens:768,pageMax:100},normalInference:{currentAddedAutomaticCalls:0,constrainedStoryCalls:1,constrainedAttempts:1,directNarratorCommandCalls:0},measurementPolicy:'Timing, UUIDs, process IDs and absolute temp paths are excluded from normative proof; raw timing/DB/WAL samples are separate.'};
}
const specifications=[
 ['R01',['T1','T2'],'Campaign-owned versioned profile/directions with empty additive default','Canonical ready only; old fields remain labelled legacy','No guessed global persona migration'],
 ['R02',['T3'],'Atomic initial binding consumes next-turn once; immutable reuse','Failed prompt spends note; historical generation requires new draft','No acceptance-time consumption'],
 ['R03',['T3','T4'],'Explicit scene/session scope boundaries expire matching active rows','Restart, location and clock do not advance scope','No world scene inference'],
 ['R04',['T2','T3','T6'],'Terminal removal and exact original replay through shared ledger','Restore/copy do not rearm terminal notes','No physical delete/replay namespace'],
 ['R05',['T5','T7'],'Only host-vouched snapshot renders before final current action','Both profiles escape historical/imported instructions','Phase 9 packer deferred'],
 ['R06',['T8'],'Factual or unconfirmed requests remain pending through confirm/dismiss','Ask-GM and Absolute Command enter exact-text review','Phase 7 factual correction deferred'],
 ['R07',['T1','T9'],'Bounded indexed scope queries and paged audit at 3000 turns/1000 terminal notes','No archive receipt scan added','No retrieval redesign'],
 ['R08',['T5','T7','T8'],'Separate working-data/trusted-meta trace and UI; original Story/action unchanged','Exact native acceptance/reopen hashes retained','No chat/archive instruction record'],
 ['R09',['T2','T3','T6'],'Data, consumption, outcome and latch decide together under process death','Backups/copies retain provenance without reactivation','No second transaction coordinator'],
 ['R10',['T7','T8'],'Closed pending operation cannot dispatch canon mutations','Confirmation explicitly applies no factual change','Phase 7 required'],
 ['R11',['T1','T2','T7','T9'],'Named router methods, central mutation service and native guards','Six core controls plus independent narrator control/latch','Static scans are syntactic, not arbitrary-code containment'],
 ['R12',['T5'],'No added automatic calls in current or constrained; one constrained Story attempt','Manual Ask-GM remains optional','Live performance comparison also recorded under R16'],
 ['R13',['T4','T7'],'Empty unambiguous import mapping with source-hashed exclusion report','Copied profile is inactive review preview; prose preserved','Mixed rules/canon/persona fields excluded'],
 ['R14',['T4','T5'],'Empty additive profile and source-version-labelled legacy inspector','Legacy controls disabled with adoption/resumption reason','No inferred defaults from historical OOC'],
 ['R15',['T6'],'Independent permanent narrator latch and original outcomes survive restore','Core rollback before first core write still legal; narrator suspended','Fix forward after narrator write; no latch reset'],
];
function retain(proof,repeatVerified) {
    const bytes=encode(proof),normativeSha256=sha(bytes);
    fs.writeFileSync(path.join(retained,'narrator-direction.json'),encode({...proof,normativeSha256,repeatVerified}));
    const validationFile=path.join(retained,'validation.json'),validation=fs.existsSync(validationFile)?JSON.parse(fs.readFileSync(validationFile)):null;
    const finalValid=validation?.sourceDigest===proof.sourceDigest && validation?.deterministicStatus==='PASS';
    const liveFile=path.join(retained,'live-smoke.json'),liveBytes=fs.existsSync(liveFile)?fs.readFileSync(liveFile):null,live=liveBytes?JSON.parse(liveBytes):null;
    const retainedSmoke=isRetainedNarratorSmoke(live,liveBytes?sha(liveBytes):'') && remediationEvidence(proof.tests).status==='PASS';
    const humanKeys=['style','scope','agency','coherence','repetition','factualChangeNonapplication'];
    const livePassed=live?.format==='phase4c-live-smoke-v1' && (live.sourceDigest===proof.sourceDigest || retainedSmoke) && live.status==='COMPLETE' && ['control','overlay'].every(label=>live.runs?.some(run=>run.label===label && run.turns?.length===7 && run.turns.every(turn=>turn.accepted && turn.acceptedHash===turn.reopenHash && turn.attempts===1))) && humanKeys.every(key=>typeof live.humanObservations?.[key]==='string' && live.humanObservations[key].trim() && live.humanObservations[key]!=='not_reviewed');
    const rows=specifications.map(([id,tests,behavior,compatibility,limit])=>({id,status:finalValid?'PASS':'DETERMINISTIC_PASS_FINAL_MATRIX_PENDING',tests,behavior,compatibility,limit,evidence:tests.flatMap(test=>groups[test]).filter((value,index,all)=>all.indexOf(value)===index).map(key=>files[key])}));
    rows.push({id:'R16',status:livePassed?'PASS':'BLOCKED',tests:['T10'],behavior:'Fresh seven-turn native control/overlay plus actual human observations',evidence:['docs/eval/phase-4c/live-smoke.json'],missing:livePassed?[]:['Current-source live comparison and reviewed style/scope/agency/coherence/repetition/factual-change observations']});
    const completion=deriveNarratorCompletion({tests:proof.tests,rows,repeatVerified,finalValid});
    fs.writeFileSync(path.join(retained,'acceptance-matrix.json'),encode({format:'phase4c-acceptance-v1',sourceDigest:proof.sourceDigest,evaluatorSha256:normativeSha256,finalValidation:finalValid?'PASS':'PENDING',...completion,status:completion.phase4Completion,liveEvidence:{binding:retainedSmoke?'retained-pre-remediation':'current-source',sourceDigest:live?.sourceDigest ?? null,sha256:liveBytes?sha(liveBytes):null,humanQuality:live?.humanQualityStatus ?? null,reason:retainedSmoke?'User-directed retention for targeted C1/C2 remediation; no new model run and no relabelled human observations.':null},rows}));
    const excluded=[['src/types/gamecontext.ts',['rulesRaw','canonState','starter','continuePrompt','sceneNote','worldVibe']],['src/services/payload/world.ts',['NPC characterization','retrieved/imported lore']],['src/services/payload/contributions/extensions.ts',['mod prompts']]];
    fs.writeFileSync(path.join(retained,'import-report.json'),encode({format:'phase4c-narrator-import-v1',sourceDigest:proof.sourceDigest,approvedMappings:[],reason:'No existing field in this source tree is unambiguously a pure campaign narrator profile.',activation:'Exact-text user review and host command required; historical OOC is never promoted.',excluded:excluded.map(([file,fields])=>({file,sha256:sha(fs.readFileSync(file)),fields,reason:'Mixed fictional state, application rules, character/reference or extension content; not eligible for automatic narrator promotion.'}))}));
    console.log(encode({deterministicStatus:'PASS',normativeSha256,repeatVerified,tests:proof.tests.reduce((sum,row)=>sum+row.assertions.length,0),acceptance:rows.map(({id,status})=>({id,status}))}));
}
try { if(process.argv.includes('--refresh')) {
    const report=JSON.parse(fs.readFileSync(path.join(retained,'narrator-direction.json'))),{normativeSha256,repeatVerified,...proof}=report;
    if(sha(encode(proof))!==normativeSha256 || proof.sourceDigest!==implementationDigest() || !repeatVerified) throw new Error('stale-deterministic-evidence');
    retain(proof,repeatVerified);
} else {
    const first=run(1),repeatVerified=process.argv.includes('--repeat');
    if(repeatVerified && encode(first)!==encode(run(2))) throw new Error('phase4c-nondeterministic-normative-output');
    retain(first,repeatVerified);
} } catch(error) {
    fs.writeFileSync(path.join(retained,'acceptance-matrix.json'),encode({format:'phase4c-acceptance-v1',sourceDigest:implementationDigest(),phase4Completion:'INCOMPLETE',status:'INCOMPLETE',reason:'Required deterministic/evaluator evidence failed; previous proof is not a current completion certificate.',error:error.message}));
    console.error(error);process.exitCode=1;
}
