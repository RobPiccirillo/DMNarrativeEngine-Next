import { Router } from 'express';

export function createNarratorDirectionRoutes(authority) {
    const router=Router(),handle=fn=>async(req,res)=>{
        try { res.json(await fn(req)); } catch(error) { res.status(error.statusCode ?? 409).json({ code:error.code ?? error.message }); }
    };
    router.get('/api/campaigns/:id/narrator',handle(req=>{
        if(Object.keys(req.query).length) throw new Error('invalid-narrator-query');
        return authority.readNarrator(req.params.id);
    }));
    router.get('/api/campaigns/:id/narrator/records',handle(req=>{
        if(Object.keys(req.query).some(key=>!['after','limit','generation','nonce','scopeVersion','pending'].includes(key)) || req.query.pending!==undefined && !['true','false'].includes(req.query.pending)) throw new Error('invalid-narrator-query');
        return authority.narratorRecords(req.params.id,{ after:Number(req.query.after ?? 0),limit:Number(req.query.limit ?? 50),generation:req.query.generation,nonce:req.query.nonce,scopeVersion:req.query.scopeVersion===undefined?undefined:Number(req.query.scopeVersion),pending:req.query.pending==='true' });
    }));
    router.post('/api/campaigns/:id/narrator/commands',handle(req=>{
        let storage;
        try { storage=JSON.parse(decodeURIComponent(req.get('X-Phase4-Storage') ?? '')); } catch { storage=undefined; }
        return authority.commandNarrator(req.params.id,req.body,storage);
    }));
    return router;
}
