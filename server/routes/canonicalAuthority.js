import { Router } from 'express';
import { openArchiveFile } from '../services/archiveFileOpener.js';

export function createCanonicalAuthorityRoutes(authority,{ openExport=openArchiveFile }={}) {
    const router=Router(),handle=fn=>async(req,res)=>{
        try { res.json(await fn(req)); } catch(error) { res.status(error.statusCode ?? 409).json({ code:error.code ?? error.message }); }
    };
    router.get('/api/campaigns/:id/assets',(req,res)=>{
        try {
            const canonicalScope=typeof req.query.generation==='string' && typeof req.query.nonce==='string',legacyScope=typeof req.query.storageToken==='string';
            if(typeof req.query.reference!=='string' || canonicalScope===legacyScope || Object.keys(req.query).some(key=>!['reference','generation','nonce','storageToken'].includes(key))) throw new Error('invalid-campaign-asset-request');
            const asset=authority.readAsset(req.params.id,req.query.reference,legacyScope?{ storageToken:req.query.storageToken }:{ generation:req.query.generation,nonce:req.query.nonce });
            res.set('Cache-Control','private, no-cache').set('X-Content-Type-Options','nosniff').set('ETag','"'+asset.hash+'"').type(asset.type).send(asset.bytes);
        } catch(error) { res.status(error.statusCode ?? 409).json({ code:error.code ?? error.message }); }
    });
    router.get('/api/campaigns/:id/authority/status',handle(req=>{
        const selected=authority.resolve(req.params.id);
        return { ...selected,...(selected.stage==='shadow'?{ shadow:authority.observeShadow(req.params.id) }:{}) };
    }));
    router.post('/api/campaigns/:id/backup',async(req,res,next)=>{
        try {
            const selected=authority.resolve(req.params.id); if(!selected.adopted) return next();
            res.json(await authority.backupCurrent(req.params.id,req.body));
        } catch(error) { res.status(error.statusCode ?? 409).json({ code:error.code ?? error.message }); }
    });
    for(const [method,suffix,action] of [['get','','list'],['get','/:ts','detail'],['patch','/:ts','label'],['delete','/:ts','remove']]) router[method]('/api/campaigns/:id/backups'+suffix,async(req,res,next)=>{
        try {
            if(!authority.resolve(req.params.id).adopted) return next();
            if(action==='label' && (!req.body || Object.keys(req.body).some(key=>key!=='label'))) throw new Error('invalid-live-backup-request');
            res.json(await authority.manageBackup(req.params.id,action,req.params.ts,req.body?.label));
        } catch(error) { res.status(error.statusCode ?? 409).json({ code:error.code ?? error.message }); }
    });
    router.get('/api/campaigns/:id/story',handle(req=>authority.readStory(req.params.id,{ after:Number(req.query.after ?? 0),limit:Number(req.query.limit ?? 50),...(req.query.head?{ expectedHead:req.query.head }:{}) })));
    router.get('/api/campaigns/:id/core/export',async(req,res)=>{
        try {
            if(Object.keys(req.query).length) throw new Error('invalid-state-export-request');
            const generated=await authority.exportState(req.params.id);
            res.download(generated.file,'State.json');
        } catch(error) { res.status(error.statusCode ?? 409).json({ code:error.code ?? error.message }); }
    });
    for(const action of ['open','export']) router.get('/api/campaigns/:id/archive/'+action,async(req,res,next)=>{
        try {
            const selected=authority.resolve(req.params.id);
            if(selected.selection!=='sqlite' && !selected.legacyAdapter) return next();
            const generated=await authority.exportStory(req.params.id);
            if(action==='export') return res.download(generated.file,'Story.md');
            await new Promise((resolve,reject)=>openExport(generated.file,error=>error?reject(error):resolve()));
            res.json({ ok:true,source:generated.source });
        } catch(error) { res.status(error.statusCode ?? 409).json({ code:error.code ?? error.message }); }
    });
    router.get('/api/campaigns/:id/core/entities/:entity/control',handle(req=>authority.readControl(req.params.id,req.params.entity)));
    router.put('/api/campaigns/:id/core/entities/:entity/control',async(req,res)=>{
        try {
            let token; try { token=JSON.parse(decodeURIComponent(req.get('X-Phase3-State-Token') ?? '')); } catch { /* Exact historical replay precedes currentness. */ }
            if(Object.keys(req.body).some(key=>!['requestId','controller','expectedControlVersion'].includes(key))) throw new Error('invalid-host-control-request');
            const result=await authority.setControl(req.params.id,{ requestId:req.body.requestId,entity:req.params.entity,controller:req.body.controller,...(Object.hasOwn(req.body,'expectedControlVersion')?{ expectedControlVersion:req.body.expectedControlVersion }:{}) },token);
            if(result.saveToken) res.set('X-Phase3-State-Token',encodeURIComponent(JSON.stringify(result.saveToken)));
            res.json(result);
        } catch(error) { res.status(error.statusCode ?? 409).json({ code:error.code ?? error.message }); }
    });
    for(const [suffix,read] of [
        ['',req=>{ const { exists,sceneCount }=authority.storyStatus(req.params.id); return { exists,sceneCount }; }],
        ['/next-scene',req=>authority.storyStatus(req.params.id).next],
        ['/index',req=>authority.archiveIndex(req.params.id)],
        ['/scenes',req=>authority.readScenes(req.params.id,String(req.query.ids ?? '').split(',').map(id=>id.trim()).filter(Boolean))],
    ]) router.get('/api/campaigns/:id/archive'+suffix,(req,res,next)=>{
        try {
            const selected=authority.resolve(req.params.id);
            if(selected.selection!=='sqlite' && !(selected.legacyAdapter)) return next();
            res.json(read(req));
        } catch(error) { res.status(error.statusCode ?? 409).json({ code:error.code ?? error.message }); }
    });
    router.get('/api/campaigns/:id/lifecycle',async(req,res,next)=>{
        try { const selected=authority.resolve(req.params.id); if(selected.selection!=='sqlite' && !(selected.legacyAdapter)) return next(); res.json(await authority.inspectDrafts(req.params.id)); }
        catch(error) { res.status(error.statusCode ?? 409).json({ code:error.code ?? error.message }); }
    });
    router.post('/api/campaigns/:id/lifecycle',async(req,res,next)=>{
        try {
            const previous=authority.replayDraft(req.params.id,req.body); if(previous) return res.json(previous);
            const selected=authority.resolve(req.params.id);
            if(selected.selection!=='sqlite' && !(selected.legacyAdapter)) return next();
            let storage; try { storage=JSON.parse(decodeURIComponent(req.get(selected.legacyAdapter?'X-Phase3-State-Token':'X-Phase4-Storage') ?? '')); } catch { /* Historical transitions resolve before currentness checks. */ }
            res.json(await authority.transitionDraft(req.params.id,req.body,storage));
        } catch(error) { res.status(error.statusCode ?? 409).json({ code:error.code ?? error.message }); }
    });
    router.post('/api/campaigns/:id/core/state-save',async(req,res)=>{
        try {
            let token; try { token=JSON.parse(decodeURIComponent(req.get('X-Phase3-State-Token') ?? '')); } catch { /* Historical retries may precede a missing current token. */ }
            const result=await authority.saveState(req.params.id,req.body,token);
            if(result.saveToken) res.set('X-Phase3-State-Token',encodeURIComponent(JSON.stringify(result.saveToken)));
            res.json(result);
        } catch(error) { res.status(error.statusCode ?? 409).json({ code:error.code ?? error.message }); }
    });
    router.patch('/api/campaigns/:id/archive/scenes/:sceneId/assistant',async(req,res,next)=>{
        try {
            if(authority.resolve(req.params.id).selection!=='sqlite') return next();
            let token; try { token=JSON.parse(decodeURIComponent(req.get('X-Phase3-State-Token') ?? '')); } catch { /* Exact retries may precede currentness. */ }
            const result=await authority.editArchive(req.params.id,{ requestId:req.get('X-Campaign-Operation-Id'),sceneId:req.params.sceneId,assistantContent:req.body.assistantContent },token);
            if(result.saveToken) res.set('X-Phase3-State-Token',encodeURIComponent(JSON.stringify(result.saveToken)));
            res.json({ ...result.value.hostResult,status:result.status });
        } catch(error) { res.status(error.statusCode ?? 409).json({ code:error.code ?? error.message }); }
    });
    router.delete('/api/campaigns/:id/archive/scenes/:sceneId',async(req,res,next)=>{
        try {
            if(authority.resolve(req.params.id).selection!=='sqlite') return next();
            let token; try { token=JSON.parse(decodeURIComponent(req.get('X-Phase3-State-Token') ?? '')); } catch { /* Exact replay precedes currentness. */ }
            const result=await authority.removeArchive(req.params.id,{ requestId:req.get('X-Campaign-Operation-Id'),sceneId:req.params.sceneId },token);
            if(result.saveToken) res.set('X-Phase3-State-Token',encodeURIComponent(JSON.stringify(result.saveToken)));
            res.json({ ...result.value.hostResult,status:result.status });
        } catch(error) { res.status(error.statusCode ?? 409).json({ code:error.code ?? error.message }); }
    });
    for(const [suffix,mode] of [['/scenes-from/:sceneId','from'],['','all']]) router.delete('/api/campaigns/:id/archive'+suffix,async(req,res,next)=>{
        try {
            if(authority.resolve(req.params.id).selection!=='sqlite') return next();
            let token; try { token=JSON.parse(decodeURIComponent(req.get('X-Phase3-State-Token') ?? '')); } catch { /* Exact replay precedes currentness. */ }
            const result=await authority.removeArchive(req.params.id,{ requestId:req.get('X-Campaign-Operation-Id'),...(mode==='from'?{ sceneId:req.params.sceneId }:{}),mode },token);
            if(result.saveToken) res.set('X-Phase3-State-Token',encodeURIComponent(JSON.stringify(result.saveToken)));
            res.json({ ...result.value.hostResult,status:result.status });
        } catch(error) { res.status(error.statusCode ?? 409).json({ code:error.code ?? error.message }); }
    });
    router.post('/api/campaigns/:id/archive/rename',async(req,res,next)=>{
        try {
            if(authority.resolve(req.params.id).selection!=='sqlite') return next();
            if(Object.keys(req.body).some(key=>!['from','to'].includes(key))) throw new Error('invalid-archive-rename');
            let token; try { token=JSON.parse(decodeURIComponent(req.get('X-Phase3-State-Token') ?? '')); } catch { /* Exact replay precedes currentness. */ }
            const result=await authority.renameArchive(req.params.id,{ requestId:req.get('X-Campaign-Operation-Id'),from:req.body.from,to:req.body.to },token);
            if(result.saveToken) res.set('X-Phase3-State-Token',encodeURIComponent(JSON.stringify(result.saveToken)));
            res.json({ ...result.value.hostResult,status:result.status });
        } catch(error) { res.status(error.statusCode ?? 409).json({ code:error.code ?? error.message }); }
    });
    router.post('/api/campaigns/:id/core/collections/:family',async(req,res)=>{
        try {
            let token; try { token=JSON.parse(decodeURIComponent(req.get('X-Phase3-State-Token') ?? '')); } catch { /* Exact historical retries do not need a current token. */ }
            const result=await authority.saveCollection(req.params.id,{ requestId:req.body.requestId,family:req.params.family,value:req.body.value },token);
            if(result.saveToken) res.set('X-Phase3-State-Token',encodeURIComponent(JSON.stringify(result.saveToken)));
            res.json(result);
        } catch(error) { res.status(error.statusCode ?? 409).json({ code:error.code ?? error.message }); }
    });
    for (const [suffix,family] of [['state','state'],['npcs','npcs'],['locations','locations'],['mod-tables/mod.enemies.instances','mod-enemies-instances']]) {
        router.get('/api/campaigns/:id/'+suffix,(req,res,next)=>{
            try {
                const selected=authority.resolve(req.params.id);
                if (selected.selection!=='sqlite' && !(selected.legacyAdapter)) return next();
                const value=family==='state'?(req.query.messageLimit===undefined?authority.hydrate(req.params.id):authority.projection(req.params.id,{ messageOffset:Number(req.query.messageOffset ?? 0),messageLimit:Number(req.query.messageLimit ?? 100) })).state:authority.readFamily(req.params.id,family);
                res.set('X-Phase3-State-Token',encodeURIComponent(JSON.stringify(authority.stateToken(req.params.id))));
                res.json(value ?? (family==='state'?null:[]));
            } catch(error) { res.status(error.statusCode ?? 409).json({ code:error.code ?? error.message }); }
        });
    }
    return router;
}

export function rejectRetiredLegacyRoutes(authority) {
    return (req,res,next)=>{
        try {
            const selected=authority.resolve(req.params.id);
            if(selected.adopted && req.method==='DELETE' && req.path==='/') return res.status(409).json({ code:'canonical-lifecycle-service-required' });
            if(selected.selection!=='sqlite' && !(selected.legacyAdapter)) return next();
            const write=['POST','PUT','PATCH','DELETE'].includes(req.method);
            if(write && (req.path==='/state' || req.path==='/npcs' || req.path==='/locations' || req.path==='/mod-tables/mod.enemies.instances')) return res.status(409).json({ code:'raw-adopted-core-replacement-rejected' });
            if(req.method==='POST' && req.path==='/archive') return res.status(409).json({ code:'raw-adopted-archive-append-rejected' });
            if((req.method==='DELETE' && req.path==='/') || /^\/(?:backups?|export|import)(?:\/|$)/.test(req.path) || req.path==='/archive/open') return res.status(409).json({ code:'canonical-lifecycle-service-required' });
            return next();
        } catch(error) { return res.status(error.statusCode ?? 409).json({ code:error.code ?? error.message }); }
    };
}
