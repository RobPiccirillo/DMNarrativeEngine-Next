import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { implementationDigest,closureChecks } from './completion-evidence.mjs';

const root=process.cwd(),directory=path.join(root,'.eval-output/phase4'); fs.mkdirSync(directory,{ recursive:true });
const sourceDigest=implementationDigest(),checks=[],reports=[],sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const member=file=>({ path:path.relative(root,file).replaceAll('\\','/'),sha256:sha(fs.readFileSync(file)) });
const vitest=(args,report)=>['node_modules/vitest/vitest.mjs','run',...args,'--maxWorkers=2',...(report?['--reporter=json','--outputFile='+path.join(directory,report)]:[])];
async function command(args,file,cwd=root) {
    return await new Promise(resolve=>{
        const fd=fs.openSync(file,'a'),child=spawn(process.execPath,args,{ cwd,windowsHide:true,stdio:['ignore',fd,fd],env:{ ...process.env,CI:'1' } });
        child.once('error',error=>{ fs.writeSync(fd,String(error)); fs.closeSync(fd); resolve(1); });
        child.once('close',code=>{ fs.closeSync(fd); resolve(code ?? 1); });
    });
}
async function check(id,commands,reportFiles=[]) {
    const file=path.join(directory,'final-'+id+'.log'); fs.writeFileSync(file,''); let code=0;
    console.log('START '+id);
    for(const entry of commands) { code=await command(entry.args ?? entry,file,entry.cwd ?? root); if(code) break; }
    checks.push({ id,code,commands:commands.map(entry=>entry.args ?? entry),...member(file) });
    for(const name of reportFiles) if(fs.existsSync(path.join(directory,name))) reports.push(member(path.join(directory,name)));
    fs.writeFileSync(path.join(directory,'validation-progress.json'),JSON.stringify({ sourceDigest,checks,reports },null,2)+'\n');
    console.log(`${code?'FAIL':'PASS'} ${id}`); return code;
}
await check('blockers-focused',[vitest(['server/__tests__/phase4/blockerRemediation.test.js','server/__tests__/phase4/configuredPrivateRoot.test.js','server/__tests__/phase4/completionEvidence.test.js','src/architecture/__tests__/phase4Boundary.test.ts'],'final-blockers-focused.json')],['final-blockers-focused.json']);
// LiveProjectionRepository is shared by normal campaign reads; run one broad
// regression pass after the focused remediations, not after individual edits.
// These processes use separate reports and disposable native fixture roots.
await Promise.all([
    check('application',[vitest([],'final-application.json')],['final-application.json']),
    check('phase4',[vitest(['server/__tests__/phase4','src/architecture/__tests__/phase4Boundary.test.ts'],'final-phase4.json')],['final-phase4.json']),
]);
await check('engine',[{ args:[path.join(root,'node_modules/vitest/vitest.mjs'),'run','--maxWorkers=2','--reporter=json','--outputFile='+path.join(directory,'final-engine.json')],cwd:path.join(root,'packages/engine') }],['final-engine.json']);
await check('purity',[['packages/engine/scripts/boundary-gate.mjs']]);
await check('contracts',[['node_modules/typescript/bin/tsc','-p','packages/engine/tsconfig.contracts.json']]);
await check('build',[['node_modules/typescript/bin/tsc','-b'],['node_modules/vite/bin/vite.js','build']]);
await check('base-app',[vitest(['src/services/turn/__tests__/baseAppGate/baseAppGate.test.ts'])]);
await check('architecture',[['scripts/architecture/check-writers.mjs'],vitest(['src/architecture/__tests__'])]);
await check('inference',[['scripts/architecture/check-inference.mjs']]);
await check('migration',[['scripts/architecture/check-migration.mjs']]);
await check('phase0',[['scripts/run-eval.mjs','compare']]);
await check('phase0-determinism',[['scripts/run-eval.mjs','verify-determinism']]);
await check('phase1l-determinism',[['scripts/run-eval.mjs','verify-determinism','--suite','phase-1l-constrained-v1']]);
await check('phase2',[['scripts/phase2/evaluate-persistence.mjs']]);
await check('phase3',[['scripts/phase3/evaluate-acceptance.mjs','verify-determinism']]);
await check('i18n',[['scripts/i18n-check.mjs']]);
await check('changed-lint',[['scripts/phase4/changed-lint.mjs']]);
{
    const projection='docs/architecture/writer-inventory.md',before=sha(fs.readFileSync(projection));
    const code=await check('writer-determinism',[['scripts/architecture/check-writers.mjs','--write-report'],['scripts/architecture/check-writers.mjs','--write-report']]);
    if(!code && sha(fs.readFileSync(projection))!==before) checks.find(row=>row.id==='writer-determinism').code=1;
}
// git itself performs this final check; it is not a Node entry point.
{
    const { spawnSync }=await import('node:child_process'),file=path.join(directory,'final-diff-check.log'),result=spawnSync('git',['diff','--check'],{ encoding:'utf8',windowsHide:true });
    fs.writeFileSync(file,(result.stdout ?? '')+(result.stderr ?? '')); checks.push({ id:'diff-check',code:result.status ?? 1,commands:[['git','diff','--check']],...member(file) });
}
if(sourceDigest!==implementationDigest()) throw new Error('source-changed-during-final-validation');
if(closureChecks.some(id=>!checks.some(row=>row.id===id))) throw new Error('incomplete-validation-driver');
fs.writeFileSync(path.join(directory,'final-validation.json'),JSON.stringify({ format:'phase4-final-validation-v1',sourceDigest,checks,reports },null,2)+'\n');
console.log('VALIDATION '+(checks.every(row=>row.code===0)?'PASS':'FAIL'));
// The evaluator repeats independently and derives completion from these exact
// current-source results plus its native scenarios and any real live evidence.
await check('authority-evaluator',[['scripts/phase4/evaluate-authority.mjs','--repeat']]);
process.exitCode=Number(checks.some(row=>row.code!==0));
