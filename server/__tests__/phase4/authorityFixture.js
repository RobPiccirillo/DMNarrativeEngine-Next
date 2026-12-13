import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { openLiveCampaignDb } from '../../db/liveCampaignDb.js';
import { CampaignRepository } from '../../repositories/live/CampaignRepository.js';
import { createStorageCatalog } from '../../services/canonicalAdoption/storageCatalog.js';
import { createAuthorityRouter } from '../../services/canonicalAuthority/router.js';
import { canonical } from '../../repositories/live/value.js';
import { createCampaignFreeze } from '../../services/canonicalAuthority/campaignFreeze.js';
import { captureSnapshot } from '../../services/campaignMigration/snapshot.js';
import { acquireLease } from '../../lib/dataDirectoryLease.js';
import { createShadowLifecycle } from '../../services/canonicalAuthority/shadowLifecycle.js';
import { importCanonicalSnapshot } from '../../services/canonicalAdoption/import.js';
// Disposable native storage shared by mounted tests and evaluator evidence.
export function createAuthorityFixtureScope() {
const roots=[],cleanup=[];
function close() {
    for(const fn of cleanup.splice(0)) fn();
    for(const root of roots.splice(0)) {
        if(path.dirname(path.resolve(root))!==path.resolve(os.tmpdir()) || !path.basename(root).startsWith('phase4-router-')) throw new Error('unsafe-test-cleanup');
        fs.rmSync(root,{ recursive:true,force:true });
    }
}
return { fixture,roots,cleanup,close };
async function fixture(stage='sqlite',turns=1) {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'phase4-router-')); roots.push(root);
    const directory=path.join(root,'campaigns'); fs.mkdirSync(directory);
    const scenes=Array.from({ length:turns },(_,index)=>({ sceneId:String(index+1).padStart(3,'0'),user:'Wait.',text:turns===1?'SQL accepted Story.':'SQL Story '+index }));
    const source=path.join(directory,'source.state.json'),bytes=Buffer.from(JSON.stringify({ context:{},messages:turns===1?[{ id:'frozen',role:'user',content:'Frozen legacy evidence' }]:scenes.flatMap((scene,index)=>[{ id:'user-'+index,role:'user',content:scene.user },{ id:'assistant-'+index,role:'assistant',content:scene.text,sceneId:scene.sceneId }]) })); fs.writeFileSync(source,bytes);
    for(const id of ['source','second']) {
        fs.writeFileSync(path.join(directory,id+'.json'),JSON.stringify({ id,name:id }));
        if(id==='second') fs.writeFileSync(path.join(directory,id+'.state.json'),JSON.stringify({ context:{},messages:[] }));
        const rows=id==='source'?scenes:[{ sceneId:'001',user:'Second.',text:'Second SQL Story.' }];
        fs.writeFileSync(path.join(directory,id+'.archive.index.json'),JSON.stringify(rows.map(row=>({ sceneId:row.sceneId }))));
        fs.writeFileSync(path.join(directory,id+'.archive.md'),rows.map(row=>`## SCENE ${row.sceneId}\n*synthetic*\n\n**[USER]**\n${row.user}\n\n**[GM]**\n${row.text}\n\n---\n\n`).join(''));
    }
    const catalog=createStorageCatalog(root);
    async function initialize(id) {
        const lease=acquireLease(root,'application-server'),freeze=createCampaignFreeze({ dataRoot:root }),runtime=createAuthorityRouter({ dataRoot:root,recoveryFence:(key,token)=>freeze.assertFrozen(key,token) });
        try {
            const lifecycle=createShadowLifecycle({ dataRoot:root,lifetimeLease:lease,authority:runtime,freeze,cutoverEnabled:true }),requestId=randomUUID(),preview=await lifecycle.preview(id,{ requestId });
            await lifecycle.publish(id,{ requestId,previewDigest:preview.report.digest }); const frozen=freeze.prepare(id);
            await lifecycle.prepare(id,{ requestId,freezeToken:frozen.token }); await lifecycle.convert(id,{ requestId,freezeToken:frozen.token });
            const record=JSON.parse(fs.readFileSync(path.join(root,'authority/campaign-operations',id,requestId,'operation.json'),'utf8'));
            for(const workspace of [record.cutover.preProofWorkspace,record.cutover.cutoverProofWorkspace]) cleanup.push(()=>{
                if(path.dirname(path.resolve(workspace))!==path.resolve(os.tmpdir()) || !path.basename(workspace).startsWith('phase4-isolated-proof-')) throw new Error('unsafe-proof-cleanup');
                fs.rmSync(workspace,{ recursive:true,force:true });
            });
        } finally { runtime.close(); lease.release(); }
    }
    if(stage==='sqlite') {
        await initialize('source'); const inspected=catalog.inspect('source'),authority=createAuthorityRouter({ dataRoot:root }); cleanup.push(()=>authority.close());
        return { root,directory,source,bytes,binding:Object.fromEntries(['campaignId','adoptionDigest','incarnation','generation','nonce'].map(key=>[key,inspected.binding[key]])),dbFile:inspected.dbFile,catalog,authority,initializeSecond:()=>initialize('second') };
    }
    catalog.classifyLegacyInventory(['source','second']); const legacy=catalog.read().entries.find(row=>row.storageKey==='source');
    captureSnapshot({ dataRoot:root,campaign:'source',artifactRoot:path.join(root,'captures'),artifactKey:'initial' });
    const snapshot=path.join(root,'captures/initial/snapshot'),file=path.join(root,'candidate.sqlite'),db=openLiveCampaignDb({ file,mode:'create-candidate' }),imported=importCanonicalSnapshot({ db,snapshot,incarnation:legacy.incarnation,generation:'generation-one',nonce:'nonce-one' }),campaigns=new CampaignRepository(db);
    cleanup.push(()=>{ if(db.open) db.close(); });
    const binding=Object.fromEntries(['campaignId','adoptionDigest','incarnation','generation','nonce'].map(key=>[key,campaigns.binding()[key]])); db.close();
    catalog.replace(catalog.read().version,entries=>entries.map(entry=>entry.storageKey==='source'?{ ...entry,...binding,rootKey:'root-one',phase:'adopting' }:entry));
    const generationRoot=path.join(root,'live-campaigns/root-one/generations/generation-one'); fs.mkdirSync(generationRoot,{ recursive:true });
    const dbFile=path.join(generationRoot,'campaign.sqlite'); fs.renameSync(file,dbFile);
    fs.mkdirSync(path.join(generationRoot,'legacy'),{ recursive:true }); fs.writeFileSync(path.join(generationRoot,'legacy/remainders.json'),canonical(imported.remainders));
    fs.mkdirSync(path.join(generationRoot,'evidence'),{ recursive:true }); fs.cpSync(snapshot,path.join(generationRoot,'evidence/initial'),{ recursive:true });
    fs.writeFileSync(path.join(root,'live-campaigns/root-one/campaign.json'),JSON.stringify({ format:'live-campaign-v1',...binding }));
    catalog.replace(catalog.read().version,entries=>entries.map(entry=>entry.storageKey==='source'?{ ...entry,phase:'ready' }:entry));
    const authority=createAuthorityRouter({ dataRoot:root }); cleanup.push(()=>authority.close());
    return { root,directory,source,bytes,binding,dbFile,catalog,authority };
}
}
