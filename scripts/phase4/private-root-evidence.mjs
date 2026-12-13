import { resolveConfig,isFileServingAllowed,normalizePath } from 'vite';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import express from 'express';
import request from 'supertest';
export async function verifyPrivateRoots(assert) {
    const previous=process.env.DATA_DIR,root=process.cwd();
    const artifacts=['live-campaigns/r/generations/g/campaign.sqlite','live-campaigns/r/generations/g/campaign.sqlite-wal','live-campaigns/r/generations/g/campaign.sqlite-shm','authority/catalog.json','authority/control.json','backups/canonical/snapshot/manifest.json','campaigns/staging/recovery/private.bin','live-campaigns/r/generations/g/legacy/remainders.json','live-campaigns/r/generations/g/evidence/source.json'];
    const outside=fs.mkdtempSync(path.join(os.tmpdir(),'phase4-vite-private-'));
    try {
        const target=path.join(outside,'real'),alias=path.join(outside,'alias');
        fs.mkdirSync(target); fs.symlinkSync(target,alias,process.platform==='win32'?'junction':'dir');
        for(const value of [undefined,'private-canonical','private [store]',path.join('public','private-canonical'),outside,path.join(alias,'not-yet-created')]) {
            if(value===undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR=value;
            const config=await resolveConfig({ configLoader:'runner' },'serve');
            const privateRoot=path.resolve(value ?? path.join(root,'data'));
            if(value===path.join(alias,'not-yet-created')) assert(!isFileServingAllowed(config,normalizePath(path.join(target,'not-yet-created',artifacts[0]))),'private-realpath-alias-served');
            const app=express(),guard=config.plugins.find(plugin=>plugin.name==='private-persistence-guard');
            assert(typeof guard?.configureServer==='function','private-public-middleware-guard-missing');
            guard.configureServer({ config,middlewares:{ use:middleware=>app.use(middleware) } });
            app.use((_req,res)=>res.status(200).end('public'));

            for(const artifact of artifacts) for(const base of [privateRoot,path.join(root,'data')]) {
                const file=normalizePath(path.join(base,artifact));
                for(const candidate of [file,'/@fs/'+file,normalizePath(path.resolve(base,'alias','..',artifact)),file.replace(/\/data\//i,'/DATA/')]) assert(!isFileServingAllowed(config,candidate),'private-root-served:'+candidate);
            }
            const fsAlias='/@fs/'+normalizePath(path.join(privateRoot,artifacts[0]));
            assert((await request(app).get(fsAlias)).status===403,'private-middleware-fs-alias-served');
            const relative=normalizePath(path.relative(root,privateRoot));
            if(!relative.startsWith('..')) assert((await request(app).get('/'+relative+'/'+artifacts[0])).status===403,'private-middleware-workspace-served');
            const fromPublic=normalizePath(path.relative(path.join(root,'public'),privateRoot));
            if(!fromPublic.startsWith('..')) assert((await request(app).get('/'+fromPublic+'/'+artifacts[0])).status===403,'private-public-directory-bypass');
            assert((await request(app).get('/src/main.tsx')).status===200,'public-middleware-denied');
            for(const publicFile of ['src/main.tsx','src/data/example.json','public/bundled-mods/example.json']) assert(isFileServingAllowed(config,normalizePath(path.join(root,publicFile))),'public-asset-denied');
        }
        // A filesystem root already ends in a separator. It must also fail
        // closed before public serving if someone configures it as DATA_DIR.
        process.env.DATA_DIR=path.parse(root).root;
        const rootConfig=await resolveConfig({ configLoader:'runner' },'serve'),rootApp=express();
        rootConfig.plugins.find(plugin=>plugin.name==='private-persistence-guard').configureServer({ config:rootConfig,middlewares:{ use:middleware=>rootApp.use(middleware) } });
        rootApp.use((_req,res)=>res.status(200).end('public'));
        assert((await request(rootApp).get('/src/main.tsx')).status===403,'filesystem-private-root-public-bypass');
        return { status:'PASS',config:'actual-vite-config-and-isFileServingAllowed',roots:['default','custom-workspace','outside-workspace','filesystem-root'],artifacts:artifacts.length,aliases:['fs','normalized-dot-segments','case','configured-realpath'],publicAssets:'allowed' };
    } finally {
        if(previous===undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR=previous;
        if(path.dirname(outside)!==path.resolve(os.tmpdir()) || !path.basename(outside).startsWith('phase4-vite-private-')) throw new Error('unsafe-cleanup');
        fs.rmSync(outside,{ recursive:true,force:true });
    }
}
