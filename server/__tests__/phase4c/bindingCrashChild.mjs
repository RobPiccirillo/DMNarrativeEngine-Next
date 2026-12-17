import fs from 'node:fs';
import { openLiveCampaignDb } from '../../db/liveCampaignDb.js';
import { createMutationService } from '../../repositories/live/MutationRepository.js';
const input=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));
const db=openLiveCampaignDb({ file:input.file,mode:'open-live',binding:input.storage });
createMutationService({ db,authorize:()=>true,boundary:point=>{ if(point===input.point) process.exit(71); } }).apply(input.command,input.storage);
if(input.point==='committed') process.exit(71);
throw new Error('unreached-boundary');
