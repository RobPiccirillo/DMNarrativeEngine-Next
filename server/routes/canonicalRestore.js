import { Router } from 'express';

export function createCanonicalRestoreRoutes({ authority,lifecycle }) {
    const router=Router();
    const validStorage=value=>value && typeof value==='object' && !Array.isArray(value) && Object.keys(value).length===5 && ['campaignId','adoptionDigest','incarnation','generation','nonce'].every(key=>typeof value[key]==='string' && value[key]);
    router.post('/api/campaigns/:id/authority/rename',async(req,res)=>{
        try {
            if(!req.body || !validStorage(req.body.storage) || Object.keys(req.body).some(key=>!['requestId','freezeToken','storage','newStorageKey'].includes(key))) throw new Error('invalid-storage-rename-request');
            res.json(await lifecycle.rename(req.params.id,req.body));
        } catch(error) { res.status(error.statusCode ?? 409).json({ code:error.code ?? error.message }); }
    });
    router.post('/api/campaigns/:id/backups/:ts/restore',async(req,res,next)=>{
        try {
            if(!authority.resolve(req.params.id).adopted) return next();
            if(!req.body || !validStorage(req.body.storage) || Object.keys(req.body).some(key=>!['requestId','freezeToken','storage'].includes(key))) throw new Error('invalid-generation-restore-request');
            res.json({ ok:true,operation:await lifecycle.restore(req.params.id,{ ...req.body,timestamp:req.params.ts }) });
        } catch(error) { res.status(error.statusCode ?? 409).json({ code:error.code ?? error.message }); }
    });
    router.post('/api/campaigns/:id/authority/restore/resume',async(req,res)=>{
        try {
            if(!req.body || !validStorage(req.body.storage) || Object.keys(req.body).some(key=>!['requestId','freezeToken','timestamp','storage'].includes(key))) throw new Error('invalid-generation-restore-request');
            res.json(await lifecycle.restore(req.params.id,req.body));
        } catch(error) { res.status(error.statusCode ?? 409).json({ code:error.code ?? error.message }); }
    });
    router.get('/api/campaigns/:id/authority/restore/status',(req,res)=>{
        try { res.json(lifecycle.status(req.params.id,{ requestId:req.query.requestId })); }
        catch(error) { res.status(error.statusCode ?? 409).json({ code:error.code ?? error.message }); }
    });
    return router;
}
