import fs from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import { createStorageCatalog } from '../services/canonicalAdoption/storageCatalog.js';
import { createLiveBackupCatalog } from '../services/canonicalAuthority/backupCatalog.js';
import { verifyLiveBackup } from '../services/canonicalAuthority/backup.js';
import { publishDurable } from '../lib/durablePublication.js';
import { canonical,digest,hash,fail } from '../repositories/live/value.js';

export function createCanonicalPortableRoutes({ dataRoot,authority,lifecycle,enabled=false }) {
    const router=Router(),root=path.resolve(dataRoot);
    router.get('/api/campaigns/:id/export',async(req,res,next)=>{
        try {
            const selected=authority.resolve(req.params.id); if(!selected.adopted) return next();
            const saved=await authority.backupCurrent(req.params.id,{ label:'Portable campaign export' });
            const binding=createStorageCatalog(root).inspect(req.params.id).binding,{ directory,manifest }=createLiveBackupCatalog({ dataRoot:root }).restoreSource(binding,saved.timestamp);
            const files=['manifest.json',...manifest.members.map(row=>row.path)].map(name=>({ path:name,base64:fs.readFileSync(path.join(directory,...name.split('/'))).toString('base64') }));
            const body={ format:'phase4-portable-campaign-v1',storageKey:req.params.id,artifactDigest:manifest.digest,files };
            res.set('Content-Disposition','attachment; filename="'+req.params.id+'.campaign"').json({ ...body,digest:digest(body) });
        } catch(error) { res.status(error.statusCode ?? 409).json({ code:error.code ?? error.message }); }
    });
    router.post('/api/campaigns/import',async(req,res,next)=>{
        try {
            if(req.body?.format==='phase4-portable-campaign-v1') fail('explicit-portable-import-mode-required');
            if(req.body?.format!=='phase4-portable-import-v1') return next();
            if(!enabled) fail('continuation-import-disabled');
            const { bundle,requestId,mode,storageKey }=req.body;
            if(Object.keys(req.body).some(key=>!['format','bundle','requestId','mode','storageKey'].includes(key)) || !['continuation','copy'].includes(mode) || typeof requestId!=='string' || !/^[a-f0-9-]{36}$/.test(requestId) || typeof storageKey!=='string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(storageKey)) fail('invalid-portable-import-request');
            const { digest:checksum,...body }=bundle ?? {};
            if(body.format!=='phase4-portable-campaign-v1' || digest(body)!==checksum || !Array.isArray(body.files) || body.files.length>100000) fail('invalid-portable-campaign');
            const seen=new Set(),decoded=body.files.map(member=>{
                if(typeof member.path!=='string' || !/^(?:manifest\.json|campaign\.sqlite(?:-wal|-shm)?|campaign\.json|catalog\.json|assets-manifest\.json|backup-metadata\.json|(?:legacy|legacy-owner|evidence|objects)\/[a-zA-Z0-9_.\/-]+)$/.test(member.path) || member.path.split('/').some(part=>!part || part==='.' || part==='..') || seen.has(member.path) || typeof member.base64!=='string') fail('unsafe-portable-member');
                seen.add(member.path); const bytes=Buffer.from(member.base64,'base64'); if(bytes.toString('base64')!==member.base64) fail('invalid-portable-member-bytes'); return { name:member.path,bytes };
            });
            const destination=path.join(root,'authority','portable-imports',requestId);
            for(let file=destination;file!==root;file=path.dirname(file)) if(fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) fail('portable-import-symlink');
            fs.mkdirSync(destination,{ recursive:true });
            for(const member of decoded) {
                const file=path.join(destination,...member.name.split('/'));
                for(let current=file;current!==destination;current=path.dirname(current)) if(fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) fail('portable-import-symlink');
                fs.mkdirSync(path.dirname(file),{ recursive:true });
                if(fs.existsSync(file)) { if(hash(fs.readFileSync(file))!==hash(member.bytes)) fail('portable-import-request-reused'); }
                else publishDurable(file,member.bytes);
            }
            if(verifyLiveBackup(destination).digest!==body.artifactDigest) fail('portable-artifact-digest-conflict');
            const operation=await lifecycle[mode==='copy'?'importCopy':'importContinuation'](storageKey,{ requestId,backup:destination });
            res.json({ id:storageKey,name:authority.readFamily(storageKey,'metadata')?.name ?? storageKey,operation });
        } catch(error) { res.status(error.statusCode ?? 409).json({ code:error.code ?? error.message }); }
    });
    return router;
}
