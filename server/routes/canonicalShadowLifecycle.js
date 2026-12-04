import { Router } from 'express';

export function createShadowLifecycleRoutes(lifecycle) {
    const router=Router();
    const handle=(action,keys)=>async(req,res)=>{
        try {
            const input=req.method==='GET'?req.query:req.body;
            if(!input || Object.keys(input).some(key=>!keys.includes(key))) throw new Error('invalid-shadow-lifecycle-request');
            res.json(await action(req.params.id,input));
        } catch(error) { res.status(error.statusCode ?? 409).json({ code:error.code ?? error.message,findings:error.findings ?? [] }); }
    };
    router.post('/api/campaigns/:id/authority/preview',handle(lifecycle.preview,['requestId']));
    router.get('/api/campaigns/:id/authority/operation',handle(lifecycle.status,['requestId']));
    router.post('/api/campaigns/:id/authority/shadow',handle(lifecycle.publish,['requestId','previewDigest']));
    router.post('/api/campaigns/:id/authority/prepare',handle(lifecycle.prepare,['requestId','freezeToken']));
    router.post('/api/campaigns/:id/authority/convert',handle(lifecycle.convert,['requestId','freezeToken']));
    router.post('/api/campaigns/:id/authority/shadow/abort',handle(lifecycle.abort,['requestId','freezeToken']));
    router.post('/api/campaigns/:id/authority/reshadow',handle(lifecycle.reshadow,['requestId','freezeToken']));
    router.post('/api/campaigns/:id/authority/operation/resume',handle(lifecycle.resume,['requestId','previewDigest','freezeToken']));
    return router;
}
