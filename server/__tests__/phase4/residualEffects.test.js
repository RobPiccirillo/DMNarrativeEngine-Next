import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach,it,expect } from 'vitest';
import { reconcileCanonicalEffects } from '../../services/canonicalAuthority/reconcileEffects.js';
import { byteVersion } from '../../lib/durablePublication.js';

const roots=[];
afterEach(()=>{ for(const root of roots.splice(0)) {
    if(path.dirname(root)!==os.tmpdir() || !path.basename(root).startsWith('phase4-residual-effects-')) throw new Error('unsafe-residual-test-cleanup');
    fs.rmSync(root,{ recursive:true,force:true });
} });
function fixture() {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'phase4-residual-effects-')); roots.push(root);
    const legacy=path.join(root,'legacy'); fs.mkdirSync(legacy);
    const file=path.join(legacy,'remainders.json'),before=Buffer.from('{"state":{"context":{"worldDay":1}}}'),after=Buffer.from('{"state":{"context":{"worldDay":2}}}'); fs.writeFileSync(file,before);
    const receipts=[],step={ target:'legacy/remainders.json',before_version:byteVersion(before),after_version:byteVersion(after),operations:JSON.stringify({ afterBase64:after.toString('base64') }) };
    const repository={ pendingEffects:()=>receipts.includes('applied')?[]:[step],markEffect:(_step,status)=>receipts.push(status) };
    return { root,legacy,file,before,after,receipts,repository };
}
it('checks the fence again at the physical residual sink after admission',()=>{
    const f=fixture(); let frozen=false;
    expect(()=>reconcileCanonicalEffects({ generationRoot:f.root,repository:f.repository,assertCurrent:()=>{ if(frozen) throw new Error('campaign-frozen'); },boundary:point=>{ if(point==='before-legacy-effect') frozen=true; } })).toThrow('campaign-frozen');
    expect(fs.readFileSync(f.file)).toEqual(f.before); expect(f.receipts).toEqual([]);
});
it('requires an explicit host currentness capability before touching any residual sink',()=>{
    const f=fixture();
    expect(()=>reconcileCanonicalEffects({ generationRoot:f.root,repository:f.repository })).toThrow('residual-currentness-proof-required');
    expect(fs.readFileSync(f.file)).toEqual(f.before); expect(f.receipts).toEqual([]);
});
it('rejects delayed reconciliation after an async yield changes currentness',async()=>{
    const f=fixture(); let current=true,resume;
    const wait=new Promise(resolve=>{ resume=resolve; }),work=(async()=>{ await wait; reconcileCanonicalEffects({ generationRoot:f.root,repository:f.repository,assertCurrent:()=>{ if(!current) throw new Error('stale-storage-currentness'); } }); })();
    current=false; resume(); await expect(work).rejects.toThrow('stale-storage-currentness');
    expect(fs.readFileSync(f.file)).toEqual(f.before); expect(f.receipts).toEqual([]);
});
it('retains externally moved residual bytes and marks their closed step blocked',()=>{
    const f=fixture(),changed=Buffer.from('{"externallyMoved":true}');
    expect(()=>reconcileCanonicalEffects({ generationRoot:f.root,repository:f.repository,assertCurrent:()=>{},boundary:point=>{ if(point==='before-legacy-effect') fs.writeFileSync(f.file,changed); } })).toThrow('legacy-effect-target-conflict');
    expect(fs.readFileSync(f.file)).toEqual(changed); expect(f.receipts).toEqual(['blocked']);
});
it('leaves the receipt pending if freeze starts after publication and resumes without repeating the file write',()=>{
    const f=fixture(); let frozen=false;
    expect(()=>reconcileCanonicalEffects({ generationRoot:f.root,repository:f.repository,assertCurrent:()=>{ if(frozen) throw new Error('campaign-frozen'); },boundary:point=>{ if(point==='after-legacy-effect') frozen=true; } })).toThrow('campaign-frozen');
    expect(fs.readFileSync(f.file)).toEqual(f.after); expect(f.receipts).toEqual([]);
    frozen=false;
    reconcileCanonicalEffects({ generationRoot:f.root,repository:f.repository,assertCurrent:()=>{ if(frozen) throw new Error('campaign-frozen'); },boundary:point=>{ if(point==='before-legacy-effect') throw new Error('repeated-file-write'); } });
    expect(f.receipts).toEqual(['applied']); expect(fs.readFileSync(f.file)).toEqual(f.after);
});
it('does not acknowledge an effect if its target moves after publication',()=>{
    const f=fixture(),changed=Buffer.from('{"changedAfterPublication":true}');
    expect(()=>reconcileCanonicalEffects({ generationRoot:f.root,repository:f.repository,assertCurrent:()=>{},boundary:point=>{ if(point==='after-legacy-effect') fs.writeFileSync(f.file,changed); } })).toThrow('legacy-effect-verification-failed');
    expect(f.receipts).toEqual(['blocked']); expect(fs.readFileSync(f.file)).toEqual(changed);
});
it('rechecks currentness inside durable publication and cleans its temporary file on rejection',()=>{
    const f=fixture();
    expect(()=>reconcileCanonicalEffects({ generationRoot:f.root,repository:f.repository,assertCurrent:()=>{
        if(fs.readdirSync(f.legacy).some(name=>name.includes('.publish-') && fs.statSync(path.join(f.legacy,name)).size>0)) throw new Error('stale-storage-currentness');
    } })).toThrow('stale-storage-currentness');
    expect(fs.readFileSync(f.file)).toEqual(f.before); expect(f.receipts).toEqual([]); expect(fs.readdirSync(f.legacy)).toEqual(['remainders.json']);
});
