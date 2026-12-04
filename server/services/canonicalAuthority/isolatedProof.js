import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { assertSeparateRecoveryRoots,verifyLiveBackup,stageLiveBackupRestore } from './backup.js';
import { canonical,digest,fail } from '../../repositories/live/value.js';
import { stageDetachedBackupRuntime } from './isolatedRuntime.js';
import { acquireLease,assertOwnedLease } from '../../lib/dataDirectoryLease.js';
import { readStrictJson } from '../../lib/durablePublication.js';

const moduleDirectory=path.dirname(fileURLToPath(import.meta.url)),codeRoot=path.resolve(moduleDirectory,'../../..'),child=path.join(moduleDirectory,'isolatedProofChild.mjs');
/** The trusted verifier gets detached artifact bytes and no original data paths.
 * Native SQLite is enabled only to reopen that declared restored database.
 * The child reopens production routing in its disposable root, with writes
 * denied by the router; it has no subprocess, worker or provider capability.
 */
export async function proveLiveRecoveryArtifact({ backup,unavailableRoots,forbiddenRoots=[] }) {
    if(!path.isAbsolute(backup) || !Array.isArray(unavailableRoots) || !unavailableRoots.length || unavailableRoots.some(root=>!path.isAbsolute(root))) fail('original-recovery-roots-required');
    const permissionFlag=process.allowedNodeEnvironmentFlags.has('--permission')?'--permission':process.allowedNodeEnvironmentFlags.has('--experimental-permission')?'--experimental-permission':null;
    if(!permissionFlag || !process.allowedNodeEnvironmentFlags.has('--allow-addons')) fail('restricted-recovery-runtime-unavailable');
    const readRoots=[path.join(codeRoot,'server'),path.join(codeRoot,'node_modules'),path.join(codeRoot,'packages','engine','dist'),path.join(codeRoot,'packages','engine','package.json'),path.join(codeRoot,'package.json'),path.join(codeRoot,'src','data','titles.json')];
    // Refuse a deployment whose data overlaps executable/runtime dependencies.
    // It must supply a separate DATA_DIR; never broaden the proof permissions.
    for(const original of unavailableRoots) for(const allowed of readRoots) assertSeparateRecoveryRoots(original,allowed);
    const manifest=verifyLiveBackup(backup),workspace=fs.mkdtempSync(path.join(os.tmpdir(),'phase4-isolated-proof-'));
    for(const root of [...unavailableRoots,...forbiddenRoots,codeRoot,backup]) assertSeparateRecoveryRoots(root,workspace);
    const detached=path.join(workspace,'artifact'),restored=path.join(workspace,'restored');
    fs.cpSync(backup,detached,{ recursive:true,errorOnExist:true });
    if(verifyLiveBackup(detached).digest!==manifest.digest) fail('detached-backup-digest-mismatch');
    stageLiveBackupRestore({ backup:detached,restoreRoot:restored });
    const runtime=stageDetachedBackupRuntime({ backup:detached,dataRoot:path.join(workspace,'runtime'),forbiddenRoots:[...unavailableRoots,...forbiddenRoots,codeRoot] }),runtimeLease=acquireLease(runtime.dataRoot,'application-server');
    const runtimeOwner={ pid:process.pid,tokenDigest:digest(assertOwnedLease(runtimeLease,runtime.dataRoot,'application-server')) };
    const args=[permissionFlag,'--allow-addons',...readRoots.concat(workspace).map(root=>'--allow-fs-read='+root),child];
    let output;
    try { output=await new Promise((resolve,reject)=>{
        const environment=Object.fromEntries(Object.entries(process.env).filter(([key])=>/^(?:SYSTEMROOT|WINDIR|PATH|TEMP|TMP)$/i.test(key)));
        const processChild=spawn(process.execPath,args,{ cwd:workspace,windowsHide:true,stdio:['pipe','pipe','pipe'],env:{ ...environment,NODE_OPTIONS:'',NODE_PATH:'' } });
        let stdout='',stderr='';
        processChild.stdout.on('data',chunk=>{ stdout+=chunk; if(stdout.length>65536) processChild.kill(); });
        processChild.stderr.on('data',chunk=>{ stderr+=chunk; if(stderr.length>65536) processChild.kill(); });
        const timer=setTimeout(()=>{ processChild.kill(); reject(new Error('isolated-restore-proof-timeout')); },60000);
        processChild.once('error',error=>{ clearTimeout(timer); reject(error); });
        processChild.once('close',code=>{ clearTimeout(timer); if(code!==0) reject(Object.assign(new Error('isolated-restore-proof-failed',{ cause:new Error(stderr.slice(-4000)) }),{ detail:stderr.slice(-4000) })); else resolve(stdout); });
        processChild.stdin.on('error',()=>{});
        processChild.stdin.end(canonical({ backup:detached,restoreRoot:restored,unavailableRoots,runtime,runtimeOwner }));
    }); assertOwnedLease(runtimeLease,runtime.dataRoot,'application-server');
    } finally { runtimeLease.release(); }
    const proof=JSON.parse(output),{ digest:checksum,...body }=proof;
    if(digest(body)!==checksum || proof.artifactDigest!==manifest.digest || proof.status!=='verified' || proof.campaign!==manifest.state.campaign || proof.sourceIsolation?.method!=='node-permission-process-v1' || proof.sourceIsolation.rootsDigest!==digest(unavailableRoots)) fail('invalid-isolated-restore-proof');
    const runtimeProof=proof.productionRuntime,control=manifest.state.control[0],playable=manifest.state.storage.gate==='ready' || manifest.state.legacyAdapter && manifest.state.storage.gate==='candidate';
    if(runtimeProof?.format!=='production-router-recovery-v1' || runtimeProof.stage!==control.stage || runtimeProof.epoch!==control.epoch || runtimeProof.firstWrite!==Boolean(control.first_write) || runtimeProof.gate!==manifest.state.storage.gate || runtimeProof.mutationAuthority!==false || runtimeProof.status!==(playable?'verified-playable-reads':'verified-closed-gameplay')) fail('isolated-production-runtime-proof-required');
    if(runtimeProof.catalogTombstones!==(readStrictJson(path.join(detached,'catalog.json')).tombstones?.length ?? 0)) fail('isolated-runtime-tombstone-history-conflict');
    // Retain the detached proof workspace for diagnosis and explicit cleanup.
    return { proof,workspace };
}
