import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { parseStableId } from '@narrative/engine/contracts/identity';
import { readStrictJson,publishDurable } from '../../lib/durablePublication.js';
import { acquireLease } from '../../lib/dataDirectoryLease.js';
import { canonical,digest,fail } from '../../repositories/live/value.js';

const safe=value=>typeof value==='string' && /^[a-zA-Z0-9_-]{1,100}$/.test(value);
export function createStorageCatalog(dataRoot) {
    const directory=path.join(path.resolve(dataRoot),'authority'),file=path.join(directory,'storage-bindings.json'),liveRoot=path.join(path.resolve(dataRoot),'live-campaigns');
    function read() {
        if (fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) fail('catalog-symlink-refused');
        const document=readStrictJson(file);
        if (!document) {
            if (fs.existsSync(liveRoot) && fs.readdirSync(liveRoot).length) fail('missing-adopted-catalog');
            return null;
        }
        return validate(document);
    }
    function validate(document) {
        const { digest:checksum,...body }=document;
        if (body.format!=='storage-bindings-v1' || !Number.isSafeInteger(body.version) || body.version<1 || !Array.isArray(body.entries) || digest(body)!==checksum) fail('invalid-storage-catalog');
        const tombstones=body.tombstones ?? [];
        if(!Array.isArray(tombstones) || tombstones.some(row=>!safe(row.storageKey) || !safe(row.incarnation) || row.phase!=='deleted' || !parseStableId(row.campaignId,'campaign') || !safe(row.rootKey) || !safe(row.generation))) fail('invalid-storage-tombstones');
        const retired=new Set();
        for(const row of tombstones) { const key=row.storageKey+'/'+row.incarnation; if(retired.has(key)) fail('duplicate-storage-tombstone'); retired.add(key); }
        const keys=new Set(),campaigns=new Set();
        for (const entry of body.entries) {
            if (!safe(entry.storageKey) || !safe(entry.incarnation) || keys.has(entry.storageKey) || !['legacy-known','adopting','ready','restoring','upgrading','quarantined','deleted'].includes(entry.phase)) fail('invalid-storage-binding');
            keys.add(entry.storageKey);
            if(retired.has(entry.storageKey+'/'+entry.incarnation)) fail('retired-storage-incarnation-reused');
            if (entry.campaignId) {
                if (!parseStableId(entry.campaignId,'campaign') || !safe(entry.rootKey) || !safe(entry.generation) || typeof entry.adoptionDigest!=='string') fail('invalid-adopted-binding');
                if (entry.phase!=='deleted' && campaigns.has(entry.campaignId)) fail('duplicate-active-continuation');
                if (entry.phase!=='deleted') campaigns.add(entry.campaignId);
            }
        }
        if (fs.existsSync(liveRoot)) {
            const boundRoots=new Set(body.entries.map(entry=>entry.rootKey).filter(Boolean));
            if (fs.lstatSync(liveRoot).isSymbolicLink() || fs.readdirSync(liveRoot,{ withFileTypes:true }).some(entry=>!entry.isDirectory() || entry.isSymbolicLink() || !boundRoots.has(entry.name))) fail('unbound-live-material');
        }
        return document;
    }
    function replace(expectedVersion,edit,{ retainedTombstones=[] }={}) {
        fs.mkdirSync(directory,{ recursive:true });
        const lease=acquireLease(directory,'catalog-update','.storage-bindings.lease');
        try {
            const current=read();
            if ((current?.version ?? 0)!==expectedVersion) fail('catalog-version-conflict');
            const entries=edit(structuredClone(current?.entries ?? []));
            const tombstones=structuredClone(current?.tombstones ?? []);
            if(!Array.isArray(retainedTombstones)) fail('invalid-storage-tombstones');
            for(const incoming of retainedTombstones) {
                const previous=tombstones.find(row=>row.storageKey===incoming.storageKey && row.incarnation===incoming.incarnation);
                if(previous && canonical(previous)!==canonical(incoming)) fail('storage-tombstone-import-conflict');
                if(!previous) tombstones.push(structuredClone(incoming));
            }
            for(const previous of current?.entries ?? []) if(previous.phase==='deleted') {
                const next=entries.find(row=>row.storageKey===previous.storageKey);
                if(!next) fail('storage-tombstone-must-be-retained');
                if(next.incarnation!==previous.incarnation) {
                    if(next.rootKey===previous.rootKey || next.campaignId && next.campaignId===previous.campaignId) fail('retired-storage-identity-reused');
                    tombstones.push(previous);
                } else if(canonical(next)!==canonical(previous)) fail('storage-tombstone-is-immutable');
            }
            const body={ format:'storage-bindings-v1',version:expectedVersion+1,entries,tombstones };
            const next={ ...body,digest:digest(body) }; validate(next);
            publishDurable(file,Buffer.from(canonical(next)));
            return read();
        } finally { lease.release(); }
    }
    function classifyLegacy(storageKey) {
        if (!safe(storageKey)) fail('invalid-storage-key');
        const current=read(),entry=current?.entries.find(entry=>entry.storageKey===storageKey);
        if (entry) return entry;
        if (fs.existsSync(liveRoot) && fs.readdirSync(liveRoot).length) fail('legacy-classification-requires-inventory');
        if (fs.existsSync(path.join(directory,storageKey+'.authority.json'))) fail('unbound-authority-evidence');
        const binding={ storageKey,incarnation:randomUUID(),phase:'legacy-known' };
        replace(current?.version ?? 0,entries=>[...entries,binding]);
        return binding;
    }
    function classifyLegacyInventory(storageKeys) {
        if(!Array.isArray(storageKeys) || storageKeys.some(key=>!safe(key)) || new Set(storageKeys).size!==storageKeys.length) fail('invalid-legacy-inventory');
        const current=read(),known=new Set((current?.entries ?? []).map(entry=>entry.storageKey));
        const additions=storageKeys.filter(key=>!known.has(key));
        if(!additions.length) return current;
        if(fs.existsSync(liveRoot) && fs.readdirSync(liveRoot).length) fail('legacy-classification-requires-inventory');
        if(fs.existsSync(directory) && fs.readdirSync(directory).some(name=>name.endsWith('.authority.json'))) fail('unbound-authority-evidence');
        return replace(current?.version ?? 0,entries=>[...entries,...additions.sort().map(storageKey=>({ storageKey,incarnation:randomUUID(),phase:'legacy-known' }))]);
    }
    function inspect(storageKey) {
        const current=read(),entry=current?.entries.find(entry=>entry.storageKey===storageKey);
        if (!entry) fail('unknown-storage-incarnation');
        if (!entry.campaignId) return { status:entry.phase==='legacy-known'?'legacy':'closed',binding:entry };
        if (entry.phase==='deleted' || entry.phase==='quarantined') return { status:'closed',binding:entry };
        const portableFile=path.join(liveRoot,entry.rootKey,'campaign.json');
        if(fs.existsSync(portableFile) && fs.lstatSync(portableFile).isSymbolicLink()) fail('adopted-portable-symlink');
        const portable=readStrictJson(portableFile);
        if (!portable || portable.format!=='live-campaign-v1' || ['campaignId','adoptionDigest','generation','incarnation'].some(key=>portable[key]!==entry[key])) fail('adopted-portable-binding-mismatch');
        const dbFile=path.join(liveRoot,entry.rootKey,'generations',entry.generation,'campaign.sqlite');
        if (!fs.existsSync(dbFile)) fail('adopted-db-missing');
        for(const part of [path.dirname(path.dirname(dbFile)),path.dirname(dbFile),dbFile]) if(fs.lstatSync(part).isSymbolicLink()) fail('adopted-generation-symlink');
        if(!fs.lstatSync(dbFile).isFile()) fail('adopted-db-missing');
        return { status:entry.phase==='ready'?'check-sql-authority':'closed',binding:entry,dbFile,portable };
    }
    return Object.freeze({ read,replace,classifyLegacy,classifyLegacyInventory,inspect });
}
