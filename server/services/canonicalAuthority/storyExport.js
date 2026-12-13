import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { canonical,digest,hash,fail } from '../../repositories/live/value.js';

/** Explicit bulk export; callers must pin SQL and residual versions together. */
export function exportCanonicalState({ generationRoot,source,projection,assertCurrent }) {
    const directory=path.join(generationRoot,'exports');
    if(fs.existsSync(directory) && fs.lstatSync(directory).isSymbolicLink()) fail('export-symlink-refused');
    fs.mkdirSync(directory,{ recursive:true });
    const destination=path.join(directory,'canonical-state-'+digest(source)+'.json'),temporary=destination+'.'+randomUUID()+'.partial';
    const document={ format:'canonical-state-export-v1',readOnly:true,source,projection },bytes=Buffer.from(canonical(document));
    let fd;
    try {
        assertCurrent(); fd=fs.openSync(temporary,'wx'); fs.writeFileSync(fd,bytes); fs.fsyncSync(fd); fs.closeSync(fd); fd=undefined;
        assertCurrent();
        if(fs.existsSync(destination)) {
            if(fs.lstatSync(destination).isSymbolicLink() || !fs.readFileSync(destination).equals(bytes)) fail('immutable-export-conflict');
            fs.unlinkSync(temporary);
        } else fs.renameSync(temporary,destination);
        fs.chmodSync(destination,0o444);
        return { format:document.format,file:destination,source,hash:hash(bytes),bytes:bytes.length };
    } finally {
        if(fd!==undefined) fs.closeSync(fd);
        if(fs.existsSync(temporary)) fs.unlinkSync(temporary);
    }
}

/** Generated Markdown is cited output. It never becomes a read/write authority. */
export function exportCanonicalStory({ generationRoot,source,remainders={},page,legacyBytes,assertCurrent }) {
    const directory=path.join(generationRoot,'exports');
    if(fs.existsSync(directory) && fs.lstatSync(directory).isSymbolicLink()) fail('export-symlink-refused');
    fs.mkdirSync(directory,{ recursive:true });
    const name='canonical-'+digest(source)+'.md',destination=path.join(directory,name),temporary=path.join(directory,'.'+name+'.'+randomUUID()+'.partial');
    const headers=new Map((remainders['archive.presentation'] ?? []).map(row=>[row.compatibilityRef,row.header]));
    let fd,after=0,count=0;
    try {
        assertCurrent(); fd=fs.openSync(temporary,'wx');
        fs.writeFileSync(fd,`<!-- Generated canonical export: ${canonical(source)} -->\n\n`);
        if(legacyBytes) { fs.writeFileSync(fd,legacyBytes); count=[...legacyBytes.toString('utf8').matchAll(/^## SCENE \d+\r?$/gm)].length; }
        else for(;;) {
            const result=page({ after,limit:200,expectedHead:source.head,generation:source.storage.generation });
            for(const row of result.rows) {
                const header=headers.get(row.sceneId); if(typeof header!=='string') fail('missing-scene-presentation');
                fs.writeFileSync(fd,`## SCENE ${row.sceneId}\n${header}**[USER]**\n${row.user_text}\n\n**[GM]**\n${row.text}\n\n---\n\n`); count++;
            }
            if(result.rows.length<200) break;
            after=result.rows.at(-1).accepted_commit;
        }
        fs.fsyncSync(fd); fs.closeSync(fd); fd=undefined; assertCurrent();
        const bytes=fs.readFileSync(temporary);
        if(fs.existsSync(destination)) {
            if(fs.lstatSync(destination).isSymbolicLink() || !fs.readFileSync(destination).equals(bytes)) fail('immutable-export-conflict');
            fs.unlinkSync(temporary);
        } else fs.renameSync(temporary,destination);
        fs.chmodSync(destination,0o444);
        return { format:'canonical-story-export-v1',file:destination,source,scenes:count,hash:hash(bytes),bytes:bytes.length };
    } finally {
        if(fd!==undefined) fs.closeSync(fd);
        if(fs.existsSync(temporary)) fs.unlinkSync(temporary);
    }
}
