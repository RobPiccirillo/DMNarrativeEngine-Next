import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require_=createRequire(import.meta.url);
let shell=null;
if(process.versions.electron) {
    try { shell=require_('electron').shell; }
    catch(error) { console.warn('[Archive] Could not load Electron shell:',error.message); }
}
/** Host-resolved file only. Routes never accept a caller-supplied path. */
export function openArchiveFile(file,callback) {
    let called=false;
    const finish=error=>{ if(called) return; called=true; callback(error); };
    if(!path.isAbsolute(file) || !fs.existsSync(file)) return void finish(Object.assign(new Error('No archive yet'),{ statusCode:404 }));
    if(shell) {
        Promise.resolve().then(()=>shell.openPath(file)).then(message=>finish(message?Object.assign(new Error('Failed to open archive: '+message),{ statusCode:500 }):null)).catch(finish);
        return;
    }
    const command=process.platform==='win32'?'cmd':process.platform==='darwin'?'open':'xdg-open',args=process.platform==='win32'?['/c','start','""',file]:[file];
    import('node:child_process').then(({ execFile })=>execFile(command,args,{ windowsHide:true },error=>finish(error || null))).catch(finish);
}
