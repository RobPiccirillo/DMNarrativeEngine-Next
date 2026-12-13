import fs from 'node:fs';
import { execFileSync,spawnSync } from 'node:child_process';
const git=args=>execFileSync('git',args,{ encoding:'utf8' }).trim().split(/\r?\n/).filter(Boolean);
const files=[...new Set([...git(['diff','--name-only','--diff-filter=ACMRT','HEAD']),...git(['ls-files','--others','--exclude-standard'])])].filter(file=>/\.(?:[cm]?js|tsx?)$/.test(file));
const eslint='node_modules/eslint/bin/eslint.js',counts=report=>{
    const result={}; for(const file of report) for(const message of file.messages) { const key=(message.ruleId ?? 'parse')+':'+message.severity; result[key]=(result[key] ?? 0)+1; } return result;
};
const rows=[];
for(const file of files) {
    const current=spawnSync(process.execPath,[eslint,'--format=json',file],{ encoding:'utf8',windowsHide:true,maxBuffer:8*1024*1024 });
    if(current.status!==0 && current.status!==1) throw new Error('changed-lint-execution-failed:'+file);
    const after=counts(JSON.parse(current.stdout));
    let before={};
    try {
        const bytes=execFileSync('git',['show','HEAD:'+file],{ stdio:['ignore','pipe','ignore'] });
        const previous=spawnSync(process.execPath,[eslint,'--format=json','--stdin','--stdin-filename',file],{ input:bytes,encoding:'utf8',windowsHide:true,maxBuffer:8*1024*1024 });
        if(previous.status!==0 && previous.status!==1) throw new Error('baseline-lint-execution-failed');
        before=counts(JSON.parse(previous.stdout));
    } catch(error) { if(error.message==='baseline-lint-execution-failed' || error instanceof SyntaxError) throw error; }
    const introduced=Object.entries(after).filter(([key,count])=>count>(before[key] ?? 0));
    rows.push({ file,before,after,introduced });
}
fs.writeFileSync('.eval-output/phase4/changed-lint-comparison.json',JSON.stringify({ status:rows.some(row=>row.introduced.length)?'FAIL':'PASS',rows },null,2)+'\n');
console.log(`Changed-file lint: ${files.length} files; ${rows.filter(row=>row.introduced.length).length} files with introduced findings.`);
process.exitCode=Number(rows.some(row=>row.introduced.length));
