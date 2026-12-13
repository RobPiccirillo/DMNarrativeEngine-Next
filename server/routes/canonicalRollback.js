import { Router } from 'express';

export function createCanonicalRollbackRoutes(lifecycle) {
    const router=Router();
    for(const suffix of ['', '/resume']) router.post('/api/campaigns/:id/authority/rollback'+suffix,async(req,res)=>{
        try {
            if(!req.body || Array.isArray(req.body) || Object.keys(req.body).some(key=>!['requestId','freezeToken'].includes(key))) throw new Error('invalid-whole-core-rollback-request');
            res.json(await lifecycle.rollback(req.params.id,req.body));
        } catch(error) { res.status(error.statusCode ?? 409).json({ code:error.code ?? error.message }); }
    });
    router.get('/api/campaigns/:id/authority/rollback/status',(req,res)=>{
        try { res.json(lifecycle.status(req.params.id,{ requestId:req.query.requestId })); }
        catch(error) { res.status(error.statusCode ?? 409).json({ code:error.code ?? error.message }); }
    });
    return router;
}
