import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { acquireLease } from '../../lib/dataDirectoryLease.js';
import { createCampaignFreeze } from '../../services/canonicalAuthority/campaignFreeze.js';
import { createAuthorityRouter } from '../../services/canonicalAuthority/router.js';
import { createGenerationRestore } from '../../services/canonicalAuthority/generationRestore.js';
import { createCanonicalRestoreRoutes } from '../../routes/canonicalRestore.js';
import { createNarratorDirectionRoutes } from '../../routes/narratorDirection.js';
import { inspectNarratorLifecycle } from './lifecycleFixture.js';

const job=JSON.parse(fs.readFileSync(process.argv[2])),root=path.resolve(job.root);
if(path.dirname(root)!==path.resolve(os.tmpdir())||!path.basename(root).startsWith('phase4c-lifecycle-'))throw new Error('disposable-lifecycle-root-required');
const freeze=createCampaignFreeze({dataRoot:root});
const authority=createAuthorityRouter({dataRoot:root,recoveryFence:(id,token)=>freeze.assertFrozen(id,token)});
let lease;
try {
    const app=express();app.use(express.json());app.use(createNarratorDirectionRoutes(authority));
    if(job.action==='inspect') {
        const response=await request(app).get(`/api/campaigns/${job.id}/narrator`);
        process.stdout.write(JSON.stringify({status:response.status,view:response.body,rows:inspectNarratorLifecycle(root,job.id)}));
    } else {
        lease=acquireLease(root,'application-server');
        const state=freeze.inspect('subject');freeze.register('subject','renderer');
        const token=state.resumeRequired?freeze.resume('subject',{token:state.token,expectedEpoch:state.epoch}).token:state.token;
        freeze.acknowledge('subject',{session:'renderer',token,drained:true});
        const lifecycle=createGenerationRestore({dataRoot:root,lifetimeLease:lease,authority,freeze,boundary:point=>{if(point===job.killAt)process.exit(71);}});
        app.use(createCanonicalRestoreRoutes({authority,lifecycle}));
        const response=await request(app).post('/api/campaigns/subject/authority/rename').send({...job.body,freezeToken:token});
        if(response.status!==200)throw new Error(JSON.stringify(response.body));
        process.stdout.write(JSON.stringify({operation:response.body,rows:inspectNarratorLifecycle(root,'renamed')}));
    }
} finally {authority.close();lease?.release();}
