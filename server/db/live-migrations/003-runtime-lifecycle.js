export const migration={
    version:3,name:'runtime-lifecycle-currentness',
    sql:`
ALTER TABLE campaign_storage ADD COLUMN lifecycle_version INTEGER NOT NULL DEFAULT 0 CHECK(lifecycle_version>=0);
ALTER TABLE campaign_storage ADD COLUMN scene_high_water INTEGER NOT NULL DEFAULT 0 CHECK(scene_high_water>=0);
ALTER TABLE campaign_storage ADD COLUMN state_version INTEGER NOT NULL DEFAULT 0 CHECK(state_version>=0);
ALTER TABLE change_set_records RENAME TO change_set_records_previous;
CREATE TABLE change_set_records (
 campaign TEXT NOT NULL,change_set TEXT NOT NULL,domain TEXT NOT NULL,record_id TEXT NOT NULL,resulting_version TEXT NOT NULL,record_key TEXT NOT NULL,
 PRIMARY KEY(campaign,change_set,domain,record_id,record_key),FOREIGN KEY(campaign,change_set) REFERENCES change_sets(campaign,id)
) STRICT;
INSERT INTO change_set_records SELECT campaign,change_set,domain,record_id,resulting_version,record_id FROM change_set_records_previous;
DROP TABLE change_set_records_previous;
CREATE INDEX changes_record ON change_set_records(campaign,domain,record_id);
CREATE INDEX acceptance_candidate_lookup ON acceptance_preparations(campaign,json_extract(candidate,'$.setId'),json_extract(candidate,'$.revisionId'));
CREATE INDEX legacy_outcome_candidate_lookup ON command_outcomes(campaign,json_extract(semantic,'$.command.payload.setId'),json_extract(semantic,'$.command.payload.revisionId')) WHERE semantic_format='legacy-story-accept-v1';
CREATE INDEX native_outcome_turn_lookup ON command_outcomes(campaign,json_extract(result,'$.turnId')) WHERE domain='narrative-evidence';
CREATE INDEX legacy_outcome_scene_lookup ON command_outcomes(campaign,json_extract(result,'$.sceneId')) WHERE semantic_format='legacy-story-accept-v1';
CREATE INDEX canonical_alias_lookup ON identity_adoptions(campaign,kind,canonical_id) WHERE compatibility_ref IS NOT NULL;
CREATE INDEX draft_turn_lookup ON draft_sets(campaign,turn_id);
CREATE TABLE turn_scene_aliases (
 campaign TEXT NOT NULL, turn_id TEXT NOT NULL, scene_number INTEGER NOT NULL CHECK(scene_number>=0), display_alias TEXT NOT NULL,
 PRIMARY KEY(campaign,turn_id), UNIQUE(campaign,scene_number), UNIQUE(campaign,display_alias),
 FOREIGN KEY(campaign,turn_id) REFERENCES turns(campaign,id)
) STRICT;
`+['INSERT','UPDATE','DELETE'].map(operation=>{
        const ref=operation==='DELETE'?'OLD':'NEW';
        return `CREATE TRIGGER turn_scene_aliases_core_${operation.toLowerCase()} BEFORE ${operation} ON turn_scene_aliases WHEN EXISTS(SELECT 1 FROM domain_authority WHERE campaign=${ref}.campaign AND stage IN('sqlite','retired')) BEGIN SELECT CASE WHEN (SELECT gate FROM campaign_storage WHERE campaign=${ref}.campaign)<>'ready' THEN RAISE(ABORT,'core-writes-disabled') END; SELECT live_core_write(${ref}.campaign); END;`;
    }).join('\n'),
};
