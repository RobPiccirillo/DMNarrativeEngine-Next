import fs from 'node:fs';
import { openLiveCampaignDb } from '../../db/liveCampaignDb.js';
import { HostNarratorRepository } from '../../repositories/live/HostNarratorRepository.js';

const input=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));
const db=openLiveCampaignDb({ file:input.file,mode:'open-live',binding:input.storage });
new HostNarratorRepository(db,input.campaign,{ boundary:point=>{ if(point===input.point) process.exit(71); } }).execute(input.request,input.storage);
if(input.point==='committed') process.exit(71);
throw new Error('unreached-process-boundary');
