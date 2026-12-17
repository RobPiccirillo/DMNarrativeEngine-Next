import { Router } from 'express';
import { assertLegacySourceQuiescent } from '../services/canonicalAdoption/legacyQuiescence.js';

export function createCampaignFreezeRoutes({ freeze,directory,authority }) {
    const router=Router(),handle=action=>async(req,res)=>{
        try { res.json(await action(req)); }
        catch(error) { res.status(error.statusCode ?? 409).json({ code:error.code ?? error.message }); }
    };
    function resolved(id) {
        if(!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error('invalid-storage-key');
        const selected=authority?.resolve(id);
        if(selected?.selection==='sqlite' || selected?.legacyAdapter) { authority.assertQuiescent(id); return; }
        assertLegacySourceQuiescent(directory,id);
    }
    function available(id) {
        const selected=authority?.resolve(id);
        if(selected?.adopted && ['frozen','recovery'].includes(selected.gate)) throw Object.assign(new Error('core-readiness-closed'),{ code:'core-readiness-closed',statusCode:409 });
    }
    router.get('/api/campaigns/:id/authority/freeze',handle(req=>freeze.inspect(req.params.id)));
    router.post('/api/campaigns/:id/authority/session',handle(req=>{ if(freeze.inspect(req.params.id).phase==='open') available(req.params.id); return freeze.register(req.params.id,req.body.session); }));
    router.post('/api/campaigns/:id/authority/work/begin',handle(req=>{ available(req.params.id); return freeze.beginWork(req.params.id,req.body); }));
    router.post('/api/campaigns/:id/authority/work/end',handle(req=>freeze.endWork(req.params.id,req.body)));
    router.post('/api/campaigns/:id/authority/freeze/prepare',handle(req=>{ resolved(req.params.id); return freeze.prepare(req.params.id); }));
    router.post('/api/campaigns/:id/authority/freeze/acknowledge',handle(req=>freeze.acknowledge(req.params.id,req.body)));
    router.post('/api/campaigns/:id/authority/freeze/resume',handle(req=>freeze.resume(req.params.id,req.body)));
    router.post('/api/campaigns/:id/authority/freeze/revoke-session',handle(req=>freeze.revokeSession(req.params.id,req.body)));
    router.post('/api/campaigns/:id/authority/freeze/cancel',handle(req=>freeze.cancel(req.params.id,{ token:req.body.token })));
    router.post('/api/campaigns/:id/authority/freeze/seal',handle(req=>freeze.seal(req.params.id,{ token:req.body.token,verifyResolved:()=>resolved(req.params.id) })));
    return router;
}

export function campaignFreezeRequestScope(freeze) {
    return (req,res,next)=>{
        const campaign=req.params.id;
        const mutation=['POST','PUT','PATCH','DELETE'].includes(req.method);
        const category=/^\/(?:backups?|export)(?:\/|$)/.test(req.path) || /^\/archive\/(?:open|export)$/.test(req.path)?'backup':/^\/import(?:\/|$)/.test(req.path)?'restore':req.path.startsWith('/archive')?'maintenance':'save';
        const scope={ campaign,session:req.get('X-Campaign-Session'),epoch:Number(req.get('X-Campaign-Writer-Epoch') ?? 0),drain:req.get('X-Campaign-Freeze-Drain'),category };
        if((!mutation && category!=='backup') || req.path.startsWith('/authority/')) return next();
        // Named core services look up consumed commands before admission and
        // recheck the host fence at their transaction/file sink after any yield.
        if(req.path.startsWith('/core/') || req.path==='/narrator/commands') return freeze.withRequest(scope,next);
        if(req.path==='/lifecycle' || req.path.startsWith('/acceptance/')) return freeze.withRequest({ ...scope,category:'acceptance' },next);
        try {
            return freeze.withRequest(scope,()=>freeze.track(campaign,category,()=>new Promise(resolve=>{
                res.once('finish',resolve); res.once('close',resolve); next();
            })));
        } catch(error) { return res.status(error.statusCode ?? 409).json({ code:error.code ?? error.message }); }
    };
}
