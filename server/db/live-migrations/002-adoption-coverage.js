export const migration = {
    version: 2, name: 'adoption-lineage-and-field-coverage',
    sql: `
ALTER TABLE turn_revisions ADD COLUMN user_text TEXT;
ALTER TABLE draft_revisions ADD COLUMN provenance_kind TEXT CHECK(provenance_kind IN('host-generation','user-edit','legacy-compatibility'));
ALTER TABLE presence ADD COLUMN on_stage_order INTEGER CHECK(on_stage_order IS NULL OR on_stage_order>=0);
ALTER TABLE draft_attempts ADD COLUMN visible_abort_text TEXT;
ALTER TABLE draft_sets ADD COLUMN conflict TEXT;
ALTER TABLE entity_aliases ADD COLUMN ordinal INTEGER NOT NULL DEFAULT 0 CHECK(ordinal>=0);
ALTER TABLE conditions ADD COLUMN ordinal INTEGER NOT NULL DEFAULT 0 CHECK(ordinal>=0);
CREATE TABLE working_message_links (
 campaign TEXT NOT NULL, id TEXT NOT NULL CHECK(live_id_valid(id,'message',campaign)), legacy_id TEXT NOT NULL,
 ordinal INTEGER NOT NULL CHECK(ordinal>=0), role TEXT NOT NULL CHECK(role IN('user','assistant')),
 draft_id TEXT NOT NULL, revision_id TEXT, attempt_id TEXT, display_revision_id TEXT,
 PRIMARY KEY(campaign,id), UNIQUE(campaign,legacy_id), UNIQUE(campaign,ordinal),
 FOREIGN KEY(campaign,draft_id) REFERENCES draft_sets(campaign,id),
 FOREIGN KEY(campaign,revision_id) REFERENCES draft_revisions(campaign,id),
 FOREIGN KEY(campaign,display_revision_id) REFERENCES draft_revisions(campaign,id),
 FOREIGN KEY(campaign,attempt_id) REFERENCES draft_attempts(campaign,id)
) STRICT;
CREATE TABLE accepted_message_links (
 campaign TEXT NOT NULL, id TEXT NOT NULL CHECK(live_id_valid(id,'message',campaign)),
 legacy_id TEXT NOT NULL, ordinal INTEGER NOT NULL CHECK(ordinal>=0), role TEXT NOT NULL CHECK(role IN('user','assistant')),
 turn_id TEXT NOT NULL, revision_id TEXT NOT NULL, display_revision_id TEXT,
 PRIMARY KEY(campaign,id), UNIQUE(campaign,legacy_id), UNIQUE(campaign,ordinal),
 FOREIGN KEY(campaign,turn_id) REFERENCES turns(campaign,id),
 FOREIGN KEY(campaign,revision_id) REFERENCES turn_revisions(campaign,id),
 FOREIGN KEY(campaign,display_revision_id) REFERENCES turn_revisions(campaign,id)
) STRICT;
CREATE INDEX accepted_messages_turn ON accepted_message_links(campaign,turn_id,role);
CREATE TABLE legacy_history_receipts (
 campaign TEXT NOT NULL, operation_key TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN('acceptance','maintenance')),
 before_head TEXT NOT NULL, after_head TEXT NOT NULL, commit_sequence INTEGER NOT NULL,
 source_locator TEXT NOT NULL, receipt TEXT NOT NULL,
 PRIMARY KEY(campaign,operation_key), UNIQUE(campaign,after_head),
 FOREIGN KEY(campaign,commit_sequence) REFERENCES commits(campaign,sequence)
) STRICT;
CREATE TABLE turn_revision_lineage (
 campaign TEXT NOT NULL, revision TEXT NOT NULL, parent_revision TEXT, operation_key TEXT,
 source_family TEXT NOT NULL, source_locator TEXT NOT NULL,
 PRIMARY KEY(campaign,revision), FOREIGN KEY(campaign,revision) REFERENCES turn_revisions(campaign,id),
 FOREIGN KEY(campaign,parent_revision) REFERENCES turn_revisions(campaign,id)
) STRICT;
CREATE TABLE legacy_core_layout (
 campaign TEXT NOT NULL REFERENCES campaigns(id), family TEXT NOT NULL, locator TEXT NOT NULL,
 fields TEXT NOT NULL, binding TEXT NOT NULL, PRIMARY KEY(campaign,family,locator)
) STRICT;
CREATE TRIGGER history_receipt_immutable_update BEFORE UPDATE ON legacy_history_receipts BEGIN SELECT RAISE(ABORT,'immutable-history-receipt'); END;
CREATE TRIGGER history_receipt_immutable_delete BEFORE DELETE ON legacy_history_receipts BEGIN SELECT RAISE(ABORT,'immutable-history-receipt'); END;
CREATE TRIGGER lineage_immutable_update BEFORE UPDATE ON turn_revision_lineage BEGIN SELECT RAISE(ABORT,'immutable-revision-lineage'); END;
CREATE TRIGGER lineage_immutable_delete BEFORE DELETE ON turn_revision_lineage BEGIN SELECT RAISE(ABORT,'immutable-revision-lineage'); END;
CREATE TRIGGER turn_revision_owner_insert BEFORE INSERT ON turn_revisions WHEN EXISTS(SELECT 1 FROM turns WHERE campaign=NEW.campaign AND id<>NEW.turn_id AND (original_revision=NEW.id OR current_revision=NEW.id)) BEGIN SELECT RAISE(ABORT,'turn-revision-owner-conflict'); END;
CREATE TRIGGER turn_revision_owner_link BEFORE UPDATE OF original_revision,current_revision ON turns WHEN EXISTS(SELECT 1 FROM turn_revisions WHERE campaign=NEW.campaign AND id IN(NEW.original_revision,NEW.current_revision) AND turn_id<>NEW.id) BEGIN SELECT RAISE(ABORT,'turn-revision-owner-conflict'); END;
CREATE TRIGGER turn_revision_owner_new BEFORE INSERT ON turns WHEN EXISTS(SELECT 1 FROM turn_revisions WHERE campaign=NEW.campaign AND id IN(NEW.original_revision,NEW.current_revision) AND turn_id<>NEW.id) BEGIN SELECT RAISE(ABORT,'turn-revision-owner-conflict'); END;
CREATE TRIGGER draft_selection_owner_insert BEFORE INSERT ON draft_selection WHEN EXISTS(SELECT 1 FROM draft_revisions WHERE campaign=NEW.campaign AND id IN(NEW.selected,NEW.displayed) AND draft<>NEW.draft) BEGIN SELECT RAISE(ABORT,'draft-selection-owner-conflict'); END;
CREATE TRIGGER draft_selection_owner_update BEFORE UPDATE ON draft_selection WHEN EXISTS(SELECT 1 FROM draft_revisions WHERE campaign=NEW.campaign AND id IN(NEW.selected,NEW.displayed) AND draft<>NEW.draft) BEGIN SELECT RAISE(ABORT,'draft-selection-owner-conflict'); END;
CREATE TRIGGER draft_revision_owner BEFORE INSERT ON draft_revisions WHEN NEW.ordinal<0 OR NEW.parent=NEW.id OR EXISTS(SELECT 1 FROM draft_revisions WHERE campaign=NEW.campaign AND id=NEW.parent AND draft<>NEW.draft) OR EXISTS(SELECT 1 FROM draft_attempts WHERE campaign=NEW.campaign AND id=NEW.attempt AND draft<>NEW.draft) OR EXISTS(SELECT 1 FROM draft_selection WHERE campaign=NEW.campaign AND draft<>NEW.draft AND (selected=NEW.id OR displayed=NEW.id)) BEGIN SELECT RAISE(ABORT,'draft-revision-owner-conflict'); END;
CREATE TRIGGER draft_attempt_owner BEFORE INSERT ON draft_attempts WHEN NEW.ordinal<0 OR NEW.source_attempt=NEW.id OR EXISTS(SELECT 1 FROM draft_attempts WHERE campaign=NEW.campaign AND id=NEW.source_attempt AND draft<>NEW.draft) OR EXISTS(SELECT 1 FROM draft_revisions WHERE campaign=NEW.campaign AND id=NEW.source_revision AND draft<>NEW.draft) OR NEW.kind NOT IN('initial','retry','swipe','continue','regenerate') OR NEW.status NOT IN('streaming','completed','failed','aborted','interrupted') BEGIN SELECT RAISE(ABORT,'draft-attempt-owner-conflict'); END;
CREATE TRIGGER draft_attempt_revision_owner BEFORE INSERT ON draft_revisions WHEN EXISTS(SELECT 1 FROM draft_attempts WHERE campaign=NEW.campaign AND source_revision=NEW.id AND draft<>NEW.draft) BEGIN SELECT RAISE(ABORT,'draft-attempt-owner-conflict'); END;
CREATE TRIGGER draft_revision_metadata BEFORE INSERT ON draft_revisions WHEN NEW.kind NOT IN('initial','retry','swipe','continue','regenerate','edit','compatibility') OR NEW.provenance_kind IS NULL OR (NEW.kind='edit' AND (NEW.parent IS NULL OR NEW.attempt IS NOT NULL OR NEW.metadata_version IS NOT NULL OR NEW.provenance_kind<>'user-edit')) OR (NEW.kind='continue' AND NEW.parent IS NULL) BEGIN SELECT RAISE(ABORT,'draft-revision-metadata-conflict'); END;
CREATE TRIGGER accepted_message_owner BEFORE INSERT ON accepted_message_links WHEN EXISTS(SELECT 1 FROM turn_revisions WHERE campaign=NEW.campaign AND id IN(NEW.revision_id,NEW.display_revision_id) AND turn_id<>NEW.turn_id) OR EXISTS(SELECT 1 FROM working_message_links WHERE campaign=NEW.campaign AND (id=NEW.id OR legacy_id=NEW.legacy_id OR ordinal=NEW.ordinal)) BEGIN SELECT RAISE(ABORT,'accepted-message-owner-conflict'); END;
CREATE TRIGGER working_message_owner BEFORE INSERT ON working_message_links WHEN EXISTS(SELECT 1 FROM draft_revisions WHERE campaign=NEW.campaign AND id IN(NEW.revision_id,NEW.display_revision_id) AND draft<>NEW.draft_id) OR EXISTS(SELECT 1 FROM draft_attempts WHERE campaign=NEW.campaign AND id=NEW.attempt_id AND draft<>NEW.draft_id) OR EXISTS(SELECT 1 FROM accepted_message_links WHERE campaign=NEW.campaign AND (id=NEW.id OR legacy_id=NEW.legacy_id OR ordinal=NEW.ordinal)) BEGIN SELECT RAISE(ABORT,'working-message-owner-conflict'); END;
CREATE TRIGGER lineage_owner BEFORE INSERT ON turn_revision_lineage WHEN NEW.parent_revision=NEW.revision OR (NEW.parent_revision IS NOT NULL AND (SELECT turn_id FROM turn_revisions WHERE campaign=NEW.campaign AND id=NEW.revision)<>(SELECT turn_id FROM turn_revisions WHERE campaign=NEW.campaign AND id=NEW.parent_revision)) BEGIN SELECT RAISE(ABORT,'revision-lineage-owner-conflict'); END;
` + ['accepted_message_links','working_message_links','turn_revision_lineage'].flatMap(table=>['INSERT','UPDATE','DELETE'].map(operation=>{
        const ref=operation==='DELETE'?'OLD':'NEW';
        return `CREATE TRIGGER ${table}_core_${operation.toLowerCase()} BEFORE ${operation} ON ${table} WHEN EXISTS(SELECT 1 FROM domain_authority WHERE campaign=${ref}.campaign AND stage IN('sqlite','retired')) BEGIN SELECT CASE WHEN (SELECT gate FROM campaign_storage WHERE campaign=${ref}.campaign)<>'ready' THEN RAISE(ABORT,'core-writes-disabled') END; SELECT live_core_write(${ref}.campaign); END;`;
    })).join('\n'),
};
