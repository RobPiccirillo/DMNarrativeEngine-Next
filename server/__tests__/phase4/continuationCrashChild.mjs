import fs from 'node:fs';
import path from 'node:path';
import { acquireLease } from '../../lib/dataDirectoryLease.js';
import { createAuthorityRouter } from '../../services/canonicalAuthority/router.js';
import { createContinuationImport } from '../../services/canonicalAuthority/continuationImport.js';

const job=JSON.parse(fs.readFileSync(process.argv[2],'utf8')),root=path.resolve(job.root);
if(path.dirname(root)!==path.resolve(job.allowedParent) || !path.basename(root).startsWith('phase4-continuation-') || !['continuation','copy'].includes(job.mode)) throw new Error('disposable-continuation-root-required');
const lifetimeLease=acquireLease(root,'application-server'),authority=createAuthorityRouter({ dataRoot:root });
try {
    const lifecycle=createContinuationImport({ dataRoot:root,lifetimeLease,authority,enabled:true,boundary:point=>{ if(point===job.killAt) process.exit(71); } });
    const method=job.mode==='copy'?'importCopy':'importContinuation',result=await lifecycle[method]('subject',{ requestId:job.requestId,backup:job.backup });
    const state=authority.resolve('subject');
    process.stdout.write(JSON.stringify({ stage:result.stage,storage:state.storage,firstWrite:state.firstWrite,messages:authority.hydrate('subject').state.messages.length }));
} finally { authority.close(); lifetimeLease.release(); }
