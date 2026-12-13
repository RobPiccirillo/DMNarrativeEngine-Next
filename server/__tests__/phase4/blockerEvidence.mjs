import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import express from 'express';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { createAuthorityFixtureScope } from './authorityFixture.js';
import { openLiveCampaignDb,runLiveCommand,liveTransaction } from '../../db/liveCampaignDb.js';
import { createCanonicalAuthorityRoutes } from '../../routes/canonicalAuthority.js';
import { createAuthorityRouter } from '../../services/canonicalAuthority/router.js';
import { CampaignRepository } from '../../repositories/live/CampaignRepository.js';
import { CanonicalRepository } from '../../repositories/live/CanonicalRepository.js';
import { AuthorityRepository } from '../../repositories/live/AuthorityRepository.js';
import { OutcomeRepository,commandSemantics } from '../../repositories/live/OutcomeRepository.js';
import { canonical,hash,storyHash } from '../../repositories/live/value.js';

// Only disposable native fixture data is seeded; reads use mounted production routes.
export async function evaluateHistoryBlockers(assert) {
    const scope=createAuthorityFixtureScope(); let db,authority;
    try {
        const f=await scope.fixture('sqlite',10); authority=f.authority;
        const app=express(); app.use(express.json(),createCanonicalAuthorityRoutes(authority));
        authority.stateToken('source');
        db=openLiveCampaignDb({ file:f.dbFile,mode:'open-live',binding:f.binding });
        const plain=value=>JSON.parse(JSON.stringify(value));
        const snapshot=()=>canonical(plain(Object.fromEntries(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(({ name })=>[name,db.prepare('SELECT * FROM "'+name+'"').all()]))));
        const before=snapshot(),storyBefore=canonical(plain(authority.readStory('source'))),token=authority.stateToken('source');
        let sinkRejected=false;
        try { new CanonicalRepository(db,f.binding.campaignId,new CampaignRepository(db)).remove({}); }
        catch(error) { sinkRejected=error.code==='canonical-history-deletion-retired'; }
        assert(sinkRejected && snapshot()===before,'C1-canonical-sink-not-retired');
        for(const suffix of ['/scenes/002','/scenes-from/002','']) {
            const response=await request(app).delete('/api/campaigns/source/archive'+suffix).set('X-Campaign-Operation-Id',randomUUID()).set('X-Phase3-State-Token',encodeURIComponent(JSON.stringify(token)));
            assert(response.status===409 && response.body.code==='canonical-history-deletion-retired','C1-destructive-request-accepted');
            assert(snapshot()===before && canonical(plain(authority.readStory('source')))===storyBefore && canonical(authority.stateToken('source'))===canonical(token),'C1-rejection-mutated-storage');
        }
        const wording=await request(app).patch('/api/campaigns/source/archive/scenes/002/assistant').set('X-Campaign-Operation-Id',randomUUID()).set('X-Phase3-State-Token',encodeURIComponent(JSON.stringify(token))).send({ assistantContent:'Maintained wording.' });
        assert(wording.status===200 && authority.readScenes('source',['002'])[0].content.includes('Maintained wording.'),'C1-wording-maintenance-broken');
        let legacyReached=false;
        app.delete('/api/campaigns/second/archive',(_req,res)=>{ legacyReached=true; res.json({ legacy:true }); });
        assert((await request(app).delete('/api/campaigns/second/archive')).body.legacy && legacyReached,'C1-unconverted-route-not-preserved');
        authority.close();
        const campaign=f.binding.campaignId,allocator=new CampaignRepository(db),story=new CanonicalRepository(db,campaign,allocator),file=path.join(path.dirname(f.dbFile),'legacy/remainders.json'),remainders=JSON.parse(fs.readFileSync(file,'utf8'));
        const originals=new Map();
        const seed=(start,end)=>{
            liveTransaction(db,()=>{ for(let n=start;n<end;n++) {
                const command=allocator.allocate('command',campaign);
                runLiveCommand(db,{ campaignId:campaign,commandId:command,domainId:'narrative-evidence',idempotency:{ mode:'command-id' } },()=>{
                    const sequence=allocator.nextCommit(campaign,'acceptance',command),text='Exact Story '+n,accepted=story.append({ userText:'Action '+n,text,hash:storyHash(text),sequence });
                    db.prepare('INSERT INTO turn_scene_aliases VALUES (?,?,?,?)').run(campaign,accepted.turnId,n+1,String(n+1).padStart(3,'0'));
                    for(const [offset,role] of [[0,'user'],[1,'assistant']]) {
                        const id='seed-'+(2*n+offset); remainders.state.messages.push({ compatibilityRef:id });
                        db.prepare('INSERT INTO accepted_message_links VALUES (?,?,?,?,?,?,?,NULL)').run(campaign,allocator.allocate('message',campaign),id,n*2+offset,role,accepted.turnId,accepted.revisionId);
                        db.prepare('INSERT INTO legacy_core_layout VALUES (?,?,?,?,?)').run(campaign,'state','messages/'+(n*2+offset),'[]','{}');
                    }
                    const receiptCommand={ campaignId:campaign,commandId:command,domainId:'narrative-evidence',idempotency:{ mode:'command-id' } },semantic=commandSemantics(receiptCommand),result=canonical(accepted);
                    db.prepare('INSERT INTO command_outcomes VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)').run(campaign,'narrative-evidence','command-id',command,command,'mutation-command-v1',semantic,hash(Buffer.from(semantic)),result,'head-v1:'+sequence,'sqlite.canonical',2,'current');
                    new AuthorityRepository(db,campaign).latch(command,sequence); originals.set(n,{ command,result,receiptCommand });
                });
            } });
            fs.writeFileSync(file,canonical(remainders));
        };
        const measure=async history=>{
            authority=createAuthorityRouter({ dataRoot:f.root });
            const mounted=express(); mounted.use(createCanonicalAuthorityRoutes(authority));
            let preparedQueries=0,outcomeLookups=0,receiptOriginLookups=0;
            const prepare=Database.prototype.prepare;
            Database.prototype.prepare=function(sql,...args) {
                preparedQueries++;
                if(sql.includes('FROM command_outcomes')) outcomeLookups++;
                if(sql.includes('SELECT c.command_id,l.operation_key FROM turns')) receiptOriginLookups++;
                return prepare.call(this,sql,...args);
            };
            let state,index,indexOutcomeLookups,indexReceiptOriginLookups,indexPreparedQueries;
            try {
                state=await request(mounted).get('/api/campaigns/source/state');
                const beforeIndex={ outcomeLookups,receiptOriginLookups,preparedQueries };
                index=await request(mounted).get('/api/campaigns/source/archive/index');
                indexOutcomeLookups=outcomeLookups-beforeIndex.outcomeLookups;
                indexReceiptOriginLookups=receiptOriginLookups-beforeIndex.receiptOriginLookups;
                indexPreparedQueries=preparedQueries-beforeIndex.preparedQueries;
            }
            finally { Database.prototype.prepare=prepare; }
            assert(state.status===200 && index.status===200,'C3-mounted-hydration-failed');
            assert(state.body.messages.length===Math.min(history*2,200) && state.body.messages.at(-1).content==='Exact Story '+(history-1),'C3-recent-story-wrong');
            assert(index.body.length===history && index.body.at(-1).sceneId===String(history).padStart(3,'0') && index.body.at(-1).acceptanceCommandId===originals.get(history-1).command,'C3-index-metadata-wrong');
            assert(outcomeLookups<=100 && receiptOriginLookups<=100 && preparedQueries<450,'C3-historical-receipt-expansion');
            assert(indexOutcomeLookups===0 && indexReceiptOriginLookups===0 && indexPreparedQueries<=50,'C3-index-expanded-receipts:'+JSON.stringify({ indexOutcomeLookups,indexReceiptOriginLookups,indexPreparedQueries }));
            authority.close();
            return { history,indexRows:index.body.length,recentMessages:state.body.messages.length,outcomeLookups,receiptOriginLookups,preparedQueries,indexOutcomeLookups,indexReceiptOriginLookups,indexPreparedQueries };
        };
        seed(10,20); const small=await measure(20);
        seed(20,3000); const large=await measure(3000);
        // Exact on-demand replay uses the production outcome repository.
        const original=originals.get(10),replay=new OutcomeRepository(db,campaign).find(original.receiptCommand);
        assert(replay.status==='duplicate' && canonical(replay.value)===original.result,'C3-original-outcome-lost');
        return { fixture:'mounted-history-blocker-remediation',C1:{ status:'PASS',operations:3,allTablesUnchanged:true,wording:'passed',unconverted:'falls-through' },C3:{ status:'PASS',small,large,index:'lightweight-full-history',receiptBound:'at most 100 recent turns for 200 messages; zero index receipt payloads',explicitHistoricalOutcome:'exact-original' } };
    } finally { authority?.close(); db?.close(); scope.close(); }
}
