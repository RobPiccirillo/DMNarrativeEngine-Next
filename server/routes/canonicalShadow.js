import { randomUUID } from 'node:crypto';

/** Successful legacy gameplay stays successful even when shadow observation fails. */
export function captureLegacyShadowOperations(authority,{ onFailure=()=>{} }={}) {
    return (req,res,next)=>{
        if(['POST','PUT','PATCH','DELETE'].includes(req.method) && !req.path.startsWith('/authority/')) {
            const campaign=req.params.id,key=`legacy-operation:${req.method}:${req.path}:${randomUUID()}`;
            res.once('finish',()=>{
                if(res.statusCode>=400) return;
                try { const observed=authority.observeShadow(campaign,key); if(observed.error) onFailure(observed.error); }
                catch { onFailure('shadow-notification-failed'); }
            });
        }
        next();
    };
}
