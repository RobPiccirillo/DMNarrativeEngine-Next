import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it,expect } from 'vitest';
import { openLiveCampaignDb,liveTransaction } from '../../db/liveCampaignDb.js';
import { CampaignRepository } from '../../repositories/live/CampaignRepository.js';
import { CanonicalRepository } from '../../repositories/live/CanonicalRepository.js';
import { LiveProjectionRepository } from '../../repositories/live/LiveProjectionRepository.js';
import { canonical,hash,storyHash } from '../../repositories/live/value.js';

it('uses indexed receipt lookups for a bounded recent message window with thousands of older commands',()=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'phase4-projection-query-')),db=openLiveCampaignDb({ file:path.join(root,'campaign.sqlite'),mode:'create-candidate' });
    try {
        const allocator=new CampaignRepository(db),campaign=allocator.initialize({ adoptionDigest:'projection-test',incarnation:'i',generation:'g',nonce:'n' }),story=new CanonicalRepository(db,campaign,allocator),messages=[];
        liveTransaction(db,()=>{
            for(let index=0;index<3000;index++) {
                const command=allocator.allocate('command',campaign),sequence=allocator.nextCommit(campaign,'acceptance',command),text='Exact Story '+index,accepted=story.append({ userText:'Action '+index,text,hash:storyHash(text),sequence });
                db.prepare('INSERT INTO turn_scene_aliases VALUES (?,?,?,?)').run(campaign,accepted.turnId,index+1,String(index+1).padStart(3,'0'));
                for(const [offset,role] of [[0,'user'],[1,'assistant']]) {
                    const legacyId='message-'+(index*2+offset); messages.push({ compatibilityRef:legacyId });
                    db.prepare('INSERT INTO accepted_message_links VALUES (?,?,?,?,?,?,?,NULL)').run(campaign,allocator.allocate('message',campaign),legacyId,index*2+offset,role,accepted.turnId,accepted.revisionId);
                    db.prepare('INSERT INTO legacy_core_layout VALUES (?,?,?,?,?)').run(campaign,'state','messages/'+(index*2+offset),'[]','{}');
                }
                const semantic=canonical({ commandId:command }),result=canonical(accepted);
                db.prepare('INSERT INTO command_outcomes VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)').run(campaign,'narrative-evidence','command-id',command,command,'mutation-command-v1',semantic,hash(Buffer.from(semantic)),result,'head-v1:'+sequence,'sqlite.canonical',2,'current');
            }
        });
        const prepare=db.prepare.bind(db),queries=[];
        db.prepare=sql=>{ queries.push(sql); return prepare(sql); };
        let view;
        try { view=new LiveProjectionRepository(db,campaign).project({ state:{ context:{},messages } },{ messageOffset:5990,messageLimit:10 }); }
        finally { db.prepare=prepare; }
        expect(view.state.messages).toHaveLength(10); expect(view.state.messages.at(-1).content).toBe('Exact Story 2999');
        const lookups=queries.filter(sql=>sql.includes('FROM command_outcomes'));
        expect(lookups).toHaveLength(5);
        for(const sql of lookups) {
            expect(sql).toContain('command_id=?'); expect(sql).not.toContain('json_extract');
            const plan=db.prepare('EXPLAIN QUERY PLAN '+sql).all(campaign,'unused').map(row=>row.detail).join(' ');
            expect(plan).toContain('outcome_command'); expect(plan).not.toContain('SCAN command_outcomes');
        }
        expect(queries.some(sql=>/SELECT \* FROM command_outcomes/.test(sql))).toBe(false);
        const messageLayout=queries.find(sql=>sql.includes("family='state' AND locator IN"));
        expect(messageLayout).toBeTruthy();
        const plan=db.prepare('EXPLAIN QUERY PLAN '+messageLayout).all(campaign,JSON.stringify(['messages/5998','messages/5999'])).map(row=>row.detail).join(' ');
        expect(plan).toContain('campaign=? AND family=? AND locator=?');
        expect(plan).not.toContain('SCAN legacy_core_layout');
        expect(db.prepare(messageLayout).all(campaign,JSON.stringify(['messages/5998','messages/5999']))).toHaveLength(2);
        expect(queries.some(sql=>sql.includes('CAST(substr(locator'))).toBe(false);
    } finally {
        db.close();
        if(path.dirname(root)!==path.resolve(os.tmpdir()) || !path.basename(root).startsWith('phase4-projection-query-')) throw new Error('unsafe-query-test-cleanup');
        fs.rmSync(root,{ recursive:true,force:true });
    }
},30000);
