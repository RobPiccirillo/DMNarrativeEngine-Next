import { Router } from 'express';

export function createCanonicalEmptyCampaignRoutes(lifecycle) {
    const router=Router();
    router.get('/api/authority/capabilities',(_req,res)=>res.json({ newEmptyInitialization:lifecycle.enabled===true,campaignDeletion:lifecycle.enabled===true,campaignRecreation:lifecycle.enabled===true }));
    router.post('/api/campaigns/:id/authority/new-empty',async(req,res)=>{
        try {
            if(!req.body || Object.keys(req.body).some(key=>!['requestId','name'].includes(key))) throw new Error('invalid-empty-campaign-request');
            res.json(await lifecycle.initialize(req.params.id,req.body));
        } catch(error) { res.status(error.statusCode ?? 409).json({ code:error.code ?? error.message }); }
    });
    router.post('/api/campaigns/:id/authority/recreate',async(req,res)=>{
        try {
            if(!req.body || Object.keys(req.body).some(key=>!['requestId','name','deletedIncarnation','assetDisposition'].includes(key))) throw new Error('invalid-recreation-request');
            res.json(await lifecycle.recreate(req.params.id,req.body));
        } catch(error) { res.status(error.statusCode ?? 409).json({ code:error.code ?? error.message }); }
    });
    router.get(['/api/campaigns/:id/authority/new-empty/status','/api/campaigns/:id/authority/recreate/status'],(req,res)=>{
        try {
            if(Object.keys(req.query).some(key=>key!=='requestId')) throw new Error('invalid-empty-campaign-request');
            res.json(lifecycle.status(req.params.id,req.query));
        } catch(error) { res.status(error.statusCode ?? 409).json({ code:error.code ?? error.message }); }
    });
    router.post(['/api/campaigns/:id/authority/new-empty/resume','/api/campaigns/:id/authority/recreate/resume'],async(req,res)=>{
        try {
            if(!req.body || Object.keys(req.body).some(key=>!['requestId','freezeToken'].includes(key))) throw new Error('invalid-empty-campaign-request');
            res.json(await lifecycle.resume(req.params.id,req.body));
        } catch(error) { res.status(error.statusCode ?? 409).json({ code:error.code ?? error.message }); }
    });
    return router;
}
