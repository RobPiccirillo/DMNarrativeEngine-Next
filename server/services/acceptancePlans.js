import { semanticBytes } from './legacyAcceptanceJournal.js';
import { validateWorldmapMovement } from './worldmapAcceptedMovement.js';
const fail=code=>{ throw Object.assign(new Error(code),{ code,statusCode:409 }); };
const protectedFields = ['pendingCommit', 'commitFailed', 'sceneId', 'draftSetId', 'selectedRevisionId', 'displayedRevisionId', 'draftHash', 'draftStatus', 'acceptanceBinding', 'swipeSet', 'swipeActiveIndex'];

export function makeAcceptancePlans(ticket,bundle,{ readState }) {
        if (!bundle || !Array.isArray(bundle.groups) || ['stakes', 'prologue', 'pressure', 'location', 'agency', 'repression', 'bookkeeping', 'travel', 'compute'].some(group => !bundle.groups.includes(group))) fail('incomplete-prepared-effect-groups');
        semanticBytes(bundle);
        for (const key of ['npcs', 'locations', 'timeline', 'relationshipNpcToMc', 'relationshipNpcToNpc', 'chapters', 'index']) {
            if (bundle[key] !== undefined && !Array.isArray(bundle[key])) fail('invalid-prepared-records');
        }
        for (const key of ['npcs', 'locations']) if (bundle[key] && (bundle[key].some(row => !row || typeof row.id !== 'string' || !row.id) || new Set(bundle[key].map(row => row.id)).size !== bundle[key].length)) fail('ambiguous-prepared-records');
        if (bundle.index && (bundle.index.length !== ticket.preview.index.length || bundle.index.some(row => !ticket.preview.index.some(original => original.sceneId === row.sceneId))
            || bundle.index.at(-1).acceptanceCommandId !== ticket.command.commandId || bundle.index.at(-1).revisionId !== ticket.command.payload.revisionId
            || bundle.index.at(-1).contentHash !== ticket.command.payload.hash)) fail('prepared-index-binding-conflict');
        const plans = [], add = (target, value) => { if (value !== undefined) plans.push({ id: target, target, kind: 'replace', afterBase64: Buffer.from(JSON.stringify(value, null, 2)).toString('base64') }); };
        plans.push({ id: 'archive', target: 'archive', kind: 'archive-append', afterBase64: Buffer.from(ticket.preview.block).toString('base64') });
        add('index', bundle.index ?? ticket.preview.index); add('entities', ticket.preview.entities); add('chapters', bundle.chapters ?? ticket.preview.chapters);
        for (const target of ['npcs', 'locations', 'timeline', 'divergence', 'relationshipNpcToMc', 'relationshipNpcToNpc']) add(target, bundle[target]);
        for (const [name, rows] of Object.entries(bundle.modTables ?? {})) {
            if (!name.startsWith('mod.') || name.startsWith('mod.worldmap.') || !Object.hasOwn(ticket.targetRegistry, name)) fail('unknown-mod-effect-target');
            add(name, rows);
        }
        if (bundle.worldmap) {
            validateWorldmapMovement(bundle.worldmap, ticket.command, ticket.worldmapInputs);
            for (const [table, value] of Object.entries(bundle.worldmap.tables)) {
                const target = `mod.worldmap.${table}`;
                if (ticket.targetRegistry[target] !== `.mod-worldmap-${table}.json`) fail('worldmap-target-binding-conflict');
                add(target, value);
            }
        }
        const changes = [];
        for (const [key, value] of Object.entries(bundle.contextPatch ?? {})) {
            if (['__proto__', 'prototype', 'constructor'].includes(key)) fail('invalid-context-effect');
            changes.push({ path: ['context', key], after: { present: true, value } });
        }
        for (const key of ['condenser', 'onStageNpcIds', 'bookkeepingTurnCounter', 'npcSuggestions', 'locationSuggestions']) {
            if (Object.hasOwn(bundle, key)) changes.push({ path: [key], after: { present: true, value: bundle[key] } });
        }
        if ((bundle.messages ?? []).some(message => !message || typeof message.id !== 'string' || protectedFields.some(field => Object.hasOwn(message, field)))) fail('spoofed-prepared-message');
        if (bundle.messages?.length) {
            const saved = readState();
            for (const message of bundle.messages) if (saved.messages.some(existing => existing.id === message.id)) fail('duplicate-prepared-message');
            if (new Set(bundle.messages.map(message => message.id)).size !== bundle.messages.length) fail('duplicate-prepared-message');
            changes.push(...bundle.messages.map(message => ({ path: ['messages', { id: message.id, create: true }], after: { present: true, value: message } })));
        }
        const candidate = ticket.command.payload;
        const message = key => ['messages', { id: candidate.assistantMessageId }, key];
        changes.push({ path: message('sceneId'), after: { present: true, value: ticket.preview.sceneId } },
            { path: message('acceptanceBinding'), after: { present: true, value: { commandId: ticket.command.commandId, revisionId: candidate.revisionId, hash: candidate.hash } } },
            ...['pendingCommit', 'commitFailed', 'swipeSet', 'swipeActiveIndex'].map(key => ({ path: message(key), after: { present: false } })),
            { path: message('draftStatus'), after: { present: true, value: 'accepted' } });
        plans.push({ id: 'state-link', target: 'state', kind: 'json-fields', changes });
        plans.push({ id: 'close-draft', target: 'drafts', kind: 'json-fields', changes: [
            { path: ['sets', { id: candidate.setId }, 'state'], after: { present: true, value: 'accepted' } },
            { path: ['sets', { id: candidate.setId }, 'selectionVersion'], after: { present: true, value: ticket.selectionVersion } },
            { path: ['activeSetId'], after: { present: true, value: null } },
        ] });
        return plans;
    }

