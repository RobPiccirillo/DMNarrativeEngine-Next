import { Router } from 'express';

export function createCanonicalRecoveryRoutes(recovery) {
    const router=Router();
    router.get('/api/campaigns/:id/authority/recovery',(req,res)=>{
        try {
            if(Object.keys(req.query).length) throw new Error('invalid-recovery-status-request');
            res.json(recovery.inspect(req.params.id));
        } catch(error) { res.status(error.statusCode ?? 409).json({ code:error.code ?? error.message }); }
    });
    return router;
}
