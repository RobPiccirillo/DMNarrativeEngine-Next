import fs from 'node:fs';
import path from 'node:path';
import { byteVersion,readExact,publishDurable } from '../../lib/durablePublication.js';
import { fail } from '../../repositories/live/value.js';

export function reconcileCanonicalEffects({ repository,generationRoot,boundary=()=>{},assertCurrent }) {
    if(typeof assertCurrent!=='function') fail('residual-currentness-proof-required');
    assertCurrent();
    const root=fs.realpathSync(generationRoot);
    for (const step of repository.pendingEffects()) {
        if (!/^legacy\/[a-zA-Z0-9_.-]+\.json$/.test(step.target)) fail('invalid-effect-target');
        const legacy=path.join(root,'legacy'),file=path.join(root,...step.target.split('/'));
        const assertTarget=()=>{ if (fs.lstatSync(legacy).isSymbolicLink() || fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) fail('effect-target-symlink'); };
        assertTarget();
        const current=byteVersion(readExact(file)),operations=JSON.parse(step.operations),after=Buffer.from(operations.afterBase64,'base64');
        if (byteVersion(after)!==step.after_version) fail('effect-content-version-mismatch');
        if (current!==step.after_version) {
            if (current!==step.before_version) { assertCurrent(); repository.markEffect(step,'blocked'); fail('legacy-effect-target-conflict'); }
            boundary('before-legacy-effect');
            const beforePublication=()=>{
                assertCurrent();
                assertTarget();
                if(byteVersion(readExact(file))!==step.before_version) { repository.markEffect(step,'blocked'); fail('legacy-effect-target-conflict'); }
            };
            beforePublication();
            publishDurable(file,after,point=>{ assertCurrent(); if(point==='temporary-synced') beforePublication(); });
            boundary('after-legacy-effect');
        }
        assertCurrent();
        assertTarget();
        if(byteVersion(readExact(file))!==step.after_version) { repository.markEffect(step,'blocked'); fail('legacy-effect-verification-failed'); }
        repository.markEffect(step,'applied'); boundary('legacy-effect-receipt');
    }
}
