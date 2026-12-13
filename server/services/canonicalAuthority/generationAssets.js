import fs from 'node:fs';
import path from 'node:path';
import { readStrictJson } from '../../lib/durablePublication.js';
import { assetLocation } from '../../lib/legacyAssetReferences.js';
import { canonical,digest,hash,fail } from '../../repositories/live/value.js';

export function generationAssetLocation({ generationRoot,parentBackupDigest,storageKey,reference }) {
    try { return assetLocation(reference,storageKey); }
    catch(error) {
        if(!parentBackupDigest || !/^[a-f0-9]{64}$/.test(parentBackupDigest)) throw error;
        const directory=path.join(generationRoot,'evidence','asset-source-'+parentBackupDigest);
        for(const part of [generationRoot,path.join(generationRoot,'evidence'),directory]) if(fs.existsSync(part) && fs.lstatSync(part).isSymbolicLink()) fail('restored-asset-symlink');
        const manifest=readStrictJson(path.join(directory,'manifest.json')),{ digest:checksum,...body }=manifest ?? {};
        if(checksum!==parentBackupDigest || digest(body)!==checksum) fail('restored-asset-source-manifest-conflict');
        const load=name=>{
            const file=path.join(directory,name); if(fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) fail('restored-asset-symlink');
            const bytes=fs.readFileSync(file),member=body.members.find(row=>row.path===name);
            if(!member || member.bytes!==bytes.length || member.hash!==hash(bytes)) fail('restored-asset-source-member-conflict'); return JSON.parse(bytes);
        };
        const assets=load('assets-manifest.json'),normalize=value=>value.replace(/^http:\/\/(?:localhost|127\.0\.0\.1):3001(?=\/assets\/)/i,'').split(/[?#]/,1)[0];
        const declared=assets.format==='live-assets-v1'?assets.assets.find(row=>normalize(row.reference)===normalize(reference)):null;
        const sourceKey=declared?normalize(declared.reference).match(/^\/assets\/campaigns\/([a-zA-Z0-9_-]{1,100})\/scene-images\//)?.[1]:null;
        if(!sourceKey || !declared.hash || declared.member!=='objects/'+declared.hash) throw error;
        return assetLocation(reference,sourceKey);
    }
}

/** Restore keeps snapshot assets inside its generation. The SQL restore action
 * binds the original backup manifest, even though its DB has since advanced. */
export function readRestoredGenerationAsset({ generationRoot,parentBackupDigest,storageKey,reference }) {
    if(!parentBackupDigest) return null;
    function member(relative) {
        if(typeof relative!=='string' || relative.includes('\\') || relative.includes(':') || relative.split('/').some(part=>!part || part==='.' || part==='..')) fail('unsafe-restored-asset-member');
        let current=path.resolve(generationRoot);
        if(fs.lstatSync(current).isSymbolicLink()) fail('restored-asset-symlink');
        for(const part of relative.split('/')) { current=path.join(current,part); if(fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) fail('restored-asset-symlink'); }
        return current;
    }
    const origin='evidence/asset-source-'+parentBackupDigest+'/',manifest=readStrictJson(member(origin+'manifest.json'));
    const { digest:checksum,...body }=manifest ?? {};
    if(body.format!=='phase4-campaign-backup-v1' || checksum!==parentBackupDigest || digest(body)!==checksum || !Array.isArray(body.members)) fail('restored-asset-source-manifest-conflict');
    const assetsBytes=fs.readFileSync(member(origin+'assets-manifest.json')),declared=body.members.find(row=>row.path==='assets-manifest.json');
    if(!declared || declared.hash!==hash(assetsBytes) || declared.bytes!==assetsBytes.length) fail('restored-asset-manifest-conflict');
    const assets=JSON.parse(assetsBytes.toString('utf8'));
    if(assets.format!=='live-assets-v1' || !Array.isArray(assets.assets)) fail('invalid-live-assets-manifest');
    const inputs={ generationRoot,parentBackupDigest,storageKey },location=generationAssetLocation({ ...inputs,reference }),matches=assets.assets.filter(row=>canonical(generationAssetLocation({ ...inputs,reference:row.reference }))===canonical(location));
    if(!matches.length) return null;
    if(matches.some(row=>row.hash!==matches[0].hash || row.bytes!==matches[0].bytes)) fail('conflicting-restored-asset-alias');
    const asset=matches[0];
    if(!asset.hash) { if(location.required) fail('required-live-asset-missing'); return null; }
    if(!/^[a-f0-9]{64}$/.test(asset.hash) || asset.member!=='objects/'+asset.hash) fail('invalid-restored-asset-object');
    const bytes=fs.readFileSync(member(asset.member)),object=body.members.find(row=>row.path===asset.member);
    if(!object || object.hash!==asset.hash || object.bytes!==asset.bytes || hash(bytes)!==asset.hash || bytes.length!==asset.bytes) fail('restored-asset-object-conflict');
    return { bytes,hash:asset.hash,reference };
}
