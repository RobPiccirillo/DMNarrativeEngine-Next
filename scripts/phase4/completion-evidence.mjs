import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

const sha=value=>createHash('sha256').update(value).digest('hex');
export const closureChecks=['application','blockers-focused','phase4','engine','purity','contracts','build','base-app','architecture','inference','migration','phase0','phase0-determinism','phase1l-determinism','phase2','phase3','i18n','changed-lint','writer-determinism','diff-check'];
const definitions={
    R01:['core','transaction'],R02:['core','adoptionCoverage','continuation'],R03:['core','transaction','projectionQueries','authorityRouter'],
    R04:['adoptionCoverage','fieldAdapterParity'],R05:['fieldAdapterParity','producerRouting'],R06:['adoptionCoverage','core'],
    R07:['producerRouting','authorityRouter','optionalCoreProposal'],R08:['producerRouting','authorityRouter','arcMigration','recoveryStatus'],
    R09:['shadowOperations','shadowLifecycle'],R10:['process','hostLifecycleProcess','continuation','phase4Boundary'],
    R11:['rehearsal','freezeCapture','residualEffects'],R12:['authorityRouter','transaction','rehearsal'],
    R13:['shadowLifecycle','hostLifecycleProcess'],R14:['restore','hostLifecycleProcess'],R15:['authorityRouter','producerRouting','phase4Boundary'],
    R16:['authorityRouter'],AC01:['transaction','residualEffects'],AC02:['transaction','process'],AC03:['shadowLifecycle','core'],
    AC04:['authorityRouter','shadowLifecycle'],AC05:['projectionQueries','authorityRouter'],AC06:['producerRouting','phase4Boundary','authorityRouter'],
    AC07:['optionalCoreProposal','fieldAdapterParity','authorityRouter'],AC08:['restore','hostLifecycleProcess'],AC09:['authorityRouter','producerRouting','nativeSqlSmoke'],
    X01:['continuation','adoptedLegacy','emptyCampaign','generationDelete','schemaUpgrade'],X02:['adoptedLegacy','restore','hostLifecycleProcess'],X03:['projectionQueries','producerRouting','phase4Boundary','nativeSqlSmoke'],
    C1:['blockerRemediation','authorityRouter','generationDelete','phase4Boundary'],
    C2:['configuredPrivateRoot'],C3:['blockerRemediation','projectionQueries','authorityRouter'],
};
const runtime={
    R01:[],R02:['mounted-portable-continuation-copy-rename'],R03:['mounted-production-authority'],R04:['mounted-host-conversion'],R05:['mounted-host-conversion'],R06:[],
    R07:['mounted-production-authority'],R08:['mounted-production-authority'],R09:['mounted-recorded-shadow-acceptance'],R10:['mounted-production-authority'],
    R11:['mounted-host-conversion'],R12:['mounted-host-conversion'],R13:['mounted-host-conversion'],R14:['mounted-host-conversion'],R15:['mounted-production-authority'],
    R16:['mounted-portable-continuation-copy-rename'],AC01:['mounted-host-conversion'],AC02:['mounted-production-authority'],AC03:['mounted-host-conversion'],
    AC04:['mounted-host-conversion'],AC05:['mounted-production-authority'],AC06:['mounted-production-authority'],AC07:['mounted-host-conversion'],
    AC08:['mounted-host-conversion'],AC09:['mounted-host-conversion'],X01:['mounted-portable-continuation-copy-rename'],X02:['mounted-host-prewrite-rollback'],X03:['mounted-host-conversion'],
};

/** Bind validation to implementation/test inputs, including newly added files. */
export function implementationDigest(root=process.cwd()) {
    const files=execFileSync('git',['ls-files','--cached','--others','--exclude-standard','-z'],{ cwd:root,encoding:'utf8' }).split('\0').filter(Boolean)
        .filter(file=>/^(?:src|server|packages\/engine|scripts)\//.test(file) || /^(?:package(?:-lock)?\.json|(?:tsconfig|vite|vitest|eslint)[^/]*|docs\/architecture\/.*\.json)$/.test(file))
        .filter(file=>fs.existsSync(path.join(root,file))).sort();
    return sha(JSON.stringify(files.map(file=>[file,sha(fs.readFileSync(path.join(root,file)))])));
}

/** Evidence is local generated output, never a manually maintained completion bit. */
export function loadClosureEvidence(root=process.cwd()) {
    const file=path.join(root,'.eval-output/phase4/final-validation.json');
    if(!fs.existsSync(file)) return { valid:false,reason:'final-validation-not-recorded',suites:[] };
    try {
        const value=JSON.parse(fs.readFileSync(file,'utf8'));
        if(value.format!=='phase4-final-validation-v1' || value.sourceDigest!==implementationDigest(root)) throw new Error('validation-source-moved');
        const read=member=>{
            if(typeof member.path!=='string' || !/^\.eval-output\/phase4\/[a-zA-Z0-9_.-]+$/.test(member.path)) throw new Error('unsafe-validation-member');
            const bytes=fs.readFileSync(path.join(root,member.path)); if(sha(bytes)!==member.sha256) throw new Error('validation-member-moved'); return bytes;
        };
        if(new Set(value.checks.map(row=>row.id)).size!==value.checks.length) throw new Error('duplicate-validation-check');
        for(const id of closureChecks) {
            const row=value.checks.find(row=>row.id===id); if(!row || row.code!==0) throw new Error('missing-or-failed-'+id);
            read(row);
        }
        const reports=value.reports.map(member=>JSON.parse(read(member)));
        if(!reports.length || reports.some(report=>report.numFailedTests || report.numFailedTestSuites || !report.numPassedTests)) throw new Error('failed-native-test-report');
        return { valid:true,suites:reports.flatMap(report=>report.testResults),sourceDigest:value.sourceDigest };
    } catch(error) { return { valid:false,reason:error.message,suites:[] }; }
}

export function deriveAuthorityCompletion({ fixtures,productionFixtures,closure,liveSmoke }) {
    const foundation=fixtures.length===4 && [0,10,250,3000].every(count=>fixtures.some(row=>row.turns===count && row.typedImport==='verified' && row.precutoverArtifact==='restored-original-unavailable' && row.cutoverArtifact==='restored-original-unavailable'));
    const scenarios=new Set(productionFixtures.map(row=>row.fixture));
    const testPassed=name=>closure.suites.some(suite=>suite.name.replaceAll('\\','/').endsWith('/'+name+'.test.'+(suite.name.endsWith('.ts')?'ts':'js')) && suite.assertionResults.some(test=>test.status==='passed') && suite.assertionResults.every(test=>['passed','pending','todo','skipped'].includes(test.status)));
    const rows=Object.entries(definitions).map(([id,tests])=>{
        const missing=[...(!foundation?['four-native-repository-fixtures']:[]),...tests.filter(name=>!testPassed(name)).map(name=>'test:'+name),...(runtime[id] ?? []).filter(name=>!scenarios.has(name)).map(name=>'scenario:'+name)];
        if(['C1','C2','C3'].includes(id) && !blockerPassed(id,productionFixtures)) missing.push('runtime-blocker:'+id);
        return { id,status:missing.length?'INCOMPLETE':'PASS',tests,scenarios:runtime[id] ?? [],missing };
    });
    // User explicitly retained the accepted seven-turn observation; no model run
    // is required for the C1-C3 changes. Preserve its original source binding and
    // exact content, rather than relabeling old observations as a new live run.
    const retainedSmoke=liveSmoke?.sourceDigest==='699e7a33cb4f68eb3a4f3610c72387bf9b0ce171604f3b22faa5d44451e4aba3' && sha(JSON.stringify(liveSmoke))==='bdcb03b763f6d7b1dcd5df6eca9a0834da00b2388d9ff448f00c4f396674179e' && ['C1','C2','C3'].every(id=>blockerPassed(id,productionFixtures));
    const smokePassed=liveSmoke?.format==='phase4-live-smoke-v1' && liveSmoke.status==='complete' && (liveSmoke.sourceDigest===closure.sourceDigest || retainedSmoke) && liveSmoke.turns?.length===7 && liveSmoke.turns.every(row=>row.accepted && row.reopenHash===row.acceptedHash && row.attempts>=1 && [row.queueWaitMs,row.ttftMs,row.commitMs,row.endToEndMs].every(value=>Number.isFinite(value) && value>=0)) && liveSmoke.observations && Object.values(liveSmoke.observations).every(value=>typeof value==='string' && value!=='not_reviewed') && liveSmoke.environment;
    rows.push({ id:'AC10',status:smokePassed?'PASS':'INCOMPLETE',tests:[],scenarios:['seven-input-live-native-sql'],missing:smokePassed?[]:['seven-input-live-native-sql-with-environment-and-human-observations'] });
    const unfulfilled=[...rows.filter(row=>row.status!=='PASS').map(row=>row.id),...(!closure.valid?['final-closure:'+closure.reason]:[])];
    return { phase4Completion:unfulfilled.length?'INCOMPLETE':'COMPLETE',acceptanceRows:rows,unfulfilled };
}

export function blockerPassed(id,fixtures) {
    const history=fixtures.find(row=>row.fixture==='mounted-history-blocker-remediation');
    if(id==='C1') return history?.C1?.status==='PASS' && history.C1.operations===3 && history.C1.allTablesUnchanged===true && history.C1.wording==='passed' && history.C1.unconverted==='falls-through';
    if(id==='C2') {
        const evidence=fixtures.find(row=>row.fixture==='configured-private-root-protection')?.C2;
        return evidence?.status==='PASS' && evidence.config==='actual-vite-config-and-isFileServingAllowed' && ['default','custom-workspace','outside-workspace'].every(root=>evidence.roots?.includes(root)) && evidence.artifacts>=9 && evidence.publicAssets==='allowed';
    }
    const evidence=history?.C3,large=evidence?.large;
    return evidence?.status==='PASS' && large?.history===3000 && large.indexRows===3000 && large.recentMessages===200 && Number.isInteger(large.outcomeLookups) && large.outcomeLookups<=100 && Number.isInteger(large.receiptOriginLookups) && large.receiptOriginLookups<=100 && Number.isInteger(large.preparedQueries) && large.preparedQueries<450 && large.indexOutcomeLookups===0 && large.indexReceiptOriginLookups===0 && evidence.explicitHistoricalOutcome==='exact-original';
}
