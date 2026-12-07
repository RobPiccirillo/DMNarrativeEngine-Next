import fs from 'node:fs';
import path from 'node:path';
import { verifyIsolatedLiveRestore } from './backup.js';
import { canonical,digest,fail } from '../../repositories/live/value.js';
import { verifyIsolatedProductionRuntime } from './isolatedRuntimeProof.js';
import { verifySchemaUpgradeSources } from './schemaUpgradeEvidence.js';

let input=''; for await(const chunk of process.stdin) input+=chunk;
const request=JSON.parse(input);
if(!process.permission || !Array.isArray(request.unavailableRoots) || !request.unavailableRoots.length) fail('restricted-restore-process-required');
for(const root of request.unavailableRoots) {
    if(!path.isAbsolute(root) || process.permission.has('fs.read',root) || process.permission.has('fs.write',root)) fail('original-source-permission-granted');
    try { fs.readdirSync(root); fail('original-live-source-still-available'); }
    catch(error) { if(error.code!=='ERR_ACCESS_DENIED') throw error; }
}
const proof=verifyIsolatedLiveRestore({ backup:request.backup,restoreRoot:request.restoreRoot,unavailableRoots:request.unavailableRoots });
const { digest:prior,...body }=proof;
if(digest(body)!==prior) fail('restore-proof-checksum-mismatch');
if(path.resolve(request.runtime?.dataRoot ?? '')!==path.join(path.dirname(request.restoreRoot),'runtime')) fail('isolated-runtime-root-conflict');
const productionRuntime=await verifyIsolatedProductionRuntime({ backup:request.backup,runtime:request.runtime,owner:request.runtimeOwner });
const schemaUpgradeSources=verifySchemaUpgradeSources(request.restoreRoot);
const result={ ...body,productionRuntime,...(schemaUpgradeSources.length?{ schemaUpgradeSources }:{}),sourceIsolation:{ method:'node-permission-process-v1',deniedRoots:request.unavailableRoots.length,rootsDigest:digest(request.unavailableRoots) } };
process.stdout.write(canonical({ ...result,digest:digest(result) }));
