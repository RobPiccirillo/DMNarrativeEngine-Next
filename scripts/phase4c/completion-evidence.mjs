export const requiredRemediationEvidence=Object.freeze({
    lifecycle:[
        'C1 preserves all active scope rows, profile, tokens, provenance, replay and accepted bytes through mounted rename and fresh-process reopen',
        'C1 resumes mounted rename after native process termination at restore-sql-committed without scope expiry',
        'C1 resumes mounted rename after native process termination at rename-locator-published without scope expiry',
        'C1 genuine mounted restore expires all active scopes, preserves displaced receipts/latch and cannot accept a caller expiration bypass',
        'C1 copy and continuation keep their own inactive-temporary/profile-review policy',
    ],
    projection:[
        'C2 ignores an older full projection response arriving after a newer refresh',
        'C2 ignores pre-rotation responses even when their content version is higher',
        'C2 ignores a request spanning a campaign switch away and back',
        'C2 ignores an audit page captured before a refreshed consumed projection',
    ],
    mounted:[
        'C2 refreshes consumed guidance after durable binding and failed generation without refreshing again for retry/swipe',
        'C2 refreshes consumed guidance after durable binding and aborted generation without refreshing again for retry/swipe',
    ],
});
export function remediationEvidence(tests) {
    const missing=[];
    for(const [id,names] of Object.entries(requiredRemediationEvidence)) for(const name of names) {
        if(!tests.find(row=>row.id===id)?.assertions.some(test=>test.name===name && test.status==='passed')) missing.push({id,name});
    }
    return {status:missing.length?'INCOMPLETE':'PASS',missing};
}
export function deriveNarratorCompletion({tests,rows,repeatVerified,finalValid}) {
    const remediation=remediationEvidence(tests);
    const allRows=Array.from({length:16},(_,index)=>'R'+String(index+1).padStart(2,'0'));
    return {phase4Completion:repeatVerified && finalValid && remediation.status==='PASS' && rows.length===16 && allRows.every(id=>rows.some(row=>row.id===id && row.status==='PASS'))?'COMPLETE':'INCOMPLETE',mandatoryRemediation:remediation};
}
// User explicitly prohibits rerunning the model smoke for this narrow review
// remediation. Retain the exact reviewed artifact, including its MIXED quality
// disposition, under its original source identity. Never rebind it to new code.
export function isRetainedNarratorSmoke(live,sha256) {
    return live?.sourceDigest==='e778c26d4482c6149fffd893d2e7392e8683df833ae29b0070973660d534f10d'
        && sha256==='6d7cb744c7f08e73e9f9ce142303c2e82bf24fd954139da80e58b6322983a2a3'
        && live.humanQualityStatus==='MIXED' && live.humanReview?.unqualifiedHumanQualityPass===false;
}
