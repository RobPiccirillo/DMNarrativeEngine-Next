import { Router } from 'express';

export function createCanonicalContinuationRoutes(lifecycle) {
    const router=Router();
    for(const [kind,method] of [['continuation','importContinuation'],['copy','importCopy']]) for(const suffix of ['', '/resume']) router.post('/api/campaigns/:id/authority/'+kind+suffix,async(req,res)=>{
        try {
            if(!req.body || Object.keys(req.body).some(key=>!['requestId','backup'].includes(key))) throw new Error('invalid-continuation-request');
            res.json(await lifecycle[method](req.params.id,req.body));
        } catch(error) { res.status(error.statusCode ?? 409).json({ code:error.code ?? error.message }); }
    });
    router.get('/api/campaigns/:id/authority/continuation/status',(req,res)=>{
        try { if(Object.keys(req.query).some(key=>key!=='requestId')) throw new Error('invalid-continuation-request'); res.json(lifecycle.status(req.params.id,req.query)); }
        catch(error) { res.status(error.statusCode ?? 409).json({ code:error.code ?? error.message }); }
    });
    return router;
}
