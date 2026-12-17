import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach,it,expect,vi } from 'vitest';
import { createAuthorityFixtureScope } from '../phase4/authorityFixture.js';
import { bindingFixture } from './bindingFixture.js';
import { canonical } from '../../repositories/live/value.js';
import { liveTransaction } from '../../db/liveCampaignDb.js';

const scope=createAuthorityFixtureScope();
afterEach(()=>scope.close());
it('T9 bounds indexed active selection and atomic binding at 0/250/3000 accepted turns with 1000 terminal directions',async()=>{
    const samples=[];
    for(const turns of [0,250,3000]) {
        const source=await scope.fixture('sqlite',turns),f=bindingFixture(source.root,source);
        try {
            const accepted=f.db.prepare('SELECT hash FROM turn_revisions ORDER BY created_commit').all();
            expect(accepted).toHaveLength(turns);
            // Batch fixture setup only; each host operation retains its own
            // guarded decision/outcome. Measured turn binding is outside this.
            liveTransaction(f.db,()=>{ for(let index=0;index<1000;index++) {
                const added=f.operation({ type:'AddTemporaryDirection',text:'Retired note '+index,scope:'scene',classification:'narrator-guidance',confirmedNonFictional:true });
                f.operation({ type:'ExpireDirection',directionId:added.value.id,expectedRowVersion:1 });
            } });
            for(const scopeName of ['session','scene','next-turn']) f.operation({ type:'AddTemporaryDirection',text:'Active '+scopeName,scope:scopeName,classification:'narrator-guidance',confirmedNonFictional:true });
            const plan=f.db.prepare("EXPLAIN QUERY PLAN SELECT * FROM narrator_directions WHERE campaign=? AND status='active' AND kind='guidance' AND scope=? AND scope_token IS ? ORDER BY ordinal LIMIT 9").all(f.campaign,'scene',f.narrator.scope().scene);
            expect(plan.every(row=>row.detail.includes('SEARCH') && row.detail.includes('narrator_active_scope'))).toBe(true);
            const pendingPlan=f.db.prepare("EXPLAIN QUERY PLAN SELECT * FROM narrator_directions WHERE campaign=? AND status='pending' AND kind='continuity-request' AND scope IS NULL AND scope_token IS NULL AND ordinal>? ORDER BY ordinal LIMIT ?").all(f.campaign,0,50);
            expect(pendingPlan.every(row=>row.detail.includes('narrator_active_scope') && row.detail.includes('SEARCH'))).toBe(true);
            const started=performance.now(),spy=vi.spyOn(f.db,'prepare');
            const snapshot=f.narrator.active(),activeSql=spy.mock.calls.map(([sql])=>sql); spy.mockRestore();
            const activeMs=performance.now()-started;
            expect(snapshot.directions).toHaveLength(3);
            expect(activeSql.filter(sql=>sql.includes('narrator_directions'))).toHaveLength(3);
            expect(activeSql.join('\n')).not.toMatch(/turn_revisions|messages|archive|command_outcomes/);
            const before=fs.statSync(f.file).size,walBefore=fs.existsSync(f.file+'-wal')?fs.statSync(f.file+'-wal').size:0,startBinding=performance.now();
            const command=f.begin(),outcome=f.apply(command),bindingMs=performance.now()-startBinding;
            expect(outcome.value.narratorBinding.snapshot).toEqual(snapshot);
            expect(f.narrator.binding(command.payload.set.id,true).snapshot).toEqual(snapshot);
            expect(f.db.prepare('SELECT hash FROM turn_revisions ORDER BY created_commit').all()).toEqual(accepted);
            expect(f.narrator.page({limit:50}).records).toHaveLength(50);
            expect(f.narrator.page({pending:true,limit:50}).records).toHaveLength(0);
            expect(()=>f.narrator.page({limit:101})).toThrow('invalid-narrator-page');
            samples.push({ turns,terminalDirections:1000,activeRows:snapshot.directions.length,activeQueries:activeSql.length,activeScopeQueries:3,activeQueryPlan:plan.map(row=>row.detail),pendingQueryPlan:pendingPlan.map(row=>row.detail),snapshotBytes:Buffer.byteLength(canonical(snapshot)),activeMs,bindingMs,databaseBytesBefore:before,databaseBytesAfter:fs.statSync(f.file).size,walBytesBefore:walBefore,walBytesAfter:fs.existsSync(f.file+'-wal')?fs.statSync(f.file+'-wal').size:0 });
        } finally { f.db.close(); }
    }
    expect(new Set(samples.map(row=>row.activeQueries)).size).toBe(1);
    const directory=path.resolve('.eval-output/phase4c'); fs.mkdirSync(directory,{recursive:true});
    fs.writeFileSync(path.join(directory,'performance-samples.json'),JSON.stringify(samples,null,2)+'\n');
},600000);
