import { Router } from 'express';

export function createCanonicalSchemaUpgradeRoutes(lifecycle) {
    const router=Router(),validStorage=value=>value && typeof value==='object' && !Array.isArray(value) && Object.keys(value).length===5 && ['campaignId','adoptionDigest','incarnation','generation','nonce'].every(key=>typeof value[key]==='string' && value[key]);
    router.get('/api/campaigns/:id/authority/upgrade/status',(req,res)=>{
        try { if(Object.keys(req.query).some(key=>key!=='requestId')) throw new Error('invalid-schema-upgrade-request'); res.json(lifecycle.status(req.params.id,req.query)); }
        catch(error) { res.status(error.statusCode ?? 409).json({ code:error.code ?? error.message }); }
    });
    for(const [suffix,method,keys] of [['prepare','prepare',['storage']],['','upgrade',['requestId','storage','freezeToken']],['resume','upgrade',['requestId','storage','freezeToken']]]) router.post('/api/campaigns/:id/authority/upgrade'+(suffix?'/'+suffix:''),async(req,res)=>{
        try {
            if(!req.body || !validStorage(req.body.storage) || Object.keys(req.body).some(key=>!keys.includes(key))) throw new Error('invalid-schema-upgrade-request');
            res.json(await lifecycle[method](req.params.id,req.body));
        } catch(error) { res.status(error.statusCode ?? 409).json({ code:error.code ?? error.message }); }
    });
    return router;
}
