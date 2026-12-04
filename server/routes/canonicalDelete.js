import { Router } from 'express';

export function createCanonicalDeleteRoutes(lifecycle) {
    const router=Router();
    for(const suffix of ['', '/resume']) router.post('/api/campaigns/:id/authority/delete'+suffix,async(req,res)=>{
        try {
            if(!req.body || Array.isArray(req.body) || Object.keys(req.body).some(key=>!['requestId','freezeToken','storage'].includes(key))) throw new Error('invalid-campaign-delete-request');
            res.json(await lifecycle.remove(req.params.id,req.body));
        } catch(error) { res.status(error.statusCode ?? 409).json({ code:error.code ?? error.message }); }
    });
    router.get('/api/campaigns/:id/authority/delete/status',(req,res)=>{
        try { res.json(lifecycle.status(req.params.id,{ requestId:req.query.requestId })); }
        catch(error) { res.status(error.statusCode ?? 409).json({ code:error.code ?? error.message }); }
    });
    return router;
}
