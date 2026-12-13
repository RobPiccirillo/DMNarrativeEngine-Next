import fs from 'node:fs';
import { openLiveCampaignDb } from '../../db/liveCampaignDb.js';
import { createMutationService } from '../../services/canonicalAuthority/mutationService.js';

const { file,binding,command,killAfter }=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));
const db=openLiveCampaignDb({ file,mode:'open-live',binding }),prepare=db.prepare.bind(db);
let writes=0;
db.prepare=sql=>{
    const statement=prepare(sql);
    if (/^\s*(?:INSERT|UPDATE|DELETE|REPLACE)\b/i.test(sql)) for (const method of ['run','get','all']) {
        const execute=statement[method].bind(statement);
        statement[method]=(...args)=>{
            const value=execute(...args); writes++;
            if (writes===killAfter) process.kill(process.pid,'SIGKILL');
            return value;
        };
    }
    return statement;
};
const result=createMutationService({ db,authorize:()=>true }).apply(command,binding);
if (killAfter==='committed') process.kill(process.pid,'SIGKILL');
process.stdout.write(JSON.stringify({ writes,status:result.status }));
db.close();
