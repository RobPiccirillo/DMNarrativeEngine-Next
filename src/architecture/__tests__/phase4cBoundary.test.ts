import fs from 'node:fs';
import { describe,it,expect } from 'vitest';
import { checkMigrationSource } from '../../../scripts/architecture/check-migration.mjs';

describe('Phase 4C authority boundary',()=>{
    it('retains exactly six core domains in the original SQL table and keeps narrator separate',()=>{
        const core=fs.readFileSync('server/db/live-migrations/001-core.js','utf8');
        expect(core).not.toContain('narrator-direction');
        const narrator=fs.readFileSync('server/db/live-migrations/023-narrator-direction.js','utf8');
        expect(narrator).toContain('CREATE TABLE narrator_authority');
        expect(narrator).not.toMatch(/ALTER TABLE domain_authority|DROP TABLE domain_authority/);
        const native=fs.readFileSync('server/db/liveCampaignDb.js','utf8');
        expect(native).toContain('rows.length!==6'); expect(native).toContain('atomic-core-decision-required');
        expect(native).toContain('atomic-narrator-decision-required');
    });
    it('recognizes every narrator table as private live SQL without granting arbitrary scripts or UI access',()=>{
        for(const table of ['narrator_authority','narrator_profiles','narrator_directions','narrator_scope_state','narrator_turn_bindings']) {
            const source=`db.prepare('UPDATE ${table} SET schema_version=1').run()`;
            expect(checkMigrationSource('scripts/untrusted.mjs',source)).toContain('scripts/untrusted.mjs: SQL outside repository capability');
            expect(checkMigrationSource('src/store/narrator.ts',source)).toContain('src/store/narrator.ts: SQL outside repository capability');
        }
    });
    it('exposes closed narrator routes with no HTTP consume or correction capability',()=>{
        const routes=fs.readFileSync('server/routes/narratorDirection.js','utf8');
        expect(routes).not.toMatch(/ConsumeDirection|applyCorrection|openLiveCampaignDb|runLiveCommand/);
        expect(routes).toContain('authority.commandNarrator');
        const host=fs.readFileSync('server/repositories/live/HostNarratorRepository.js','utf8');
        expect(host).toContain('new WeakSet([command])');
        expect(host).toContain('host.narrator-editor');
    });
});
