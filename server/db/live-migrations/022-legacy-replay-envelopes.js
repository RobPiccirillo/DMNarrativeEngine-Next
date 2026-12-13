export const migration={ version:22,name:'displaced-legacy-acceptance-replay-envelopes',sql:`
CREATE TABLE legacy_replay_envelopes (
 campaign TEXT NOT NULL REFERENCES campaigns(id),
 domain TEXT NOT NULL CHECK(domain='narrative-evidence'),
 mode TEXT NOT NULL CHECK(mode='command-id'),
 operation_key TEXT NOT NULL,
 command_id TEXT NOT NULL,
 envelope TEXT NOT NULL CHECK(json_valid(envelope)),
 digest TEXT NOT NULL CHECK(length(digest)=64),
 PRIMARY KEY(campaign,operation_key),
 FOREIGN KEY(campaign,domain,mode,operation_key) REFERENCES command_outcomes(campaign,domain,mode,logical_key)
) STRICT;
CREATE TRIGGER legacy_replay_envelope_no_update BEFORE UPDATE ON legacy_replay_envelopes BEGIN SELECT RAISE(ABORT,'immutable-legacy-replay-envelope'); END;
CREATE TRIGGER legacy_replay_envelope_no_delete BEFORE DELETE ON legacy_replay_envelopes BEGIN SELECT RAISE(ABORT,'retained-legacy-replay-envelope'); END;
CREATE INDEX legacy_outcome_candidate ON command_outcomes(campaign,json_extract(semantic,'$.command.payload.setId'),json_extract(semantic,'$.command.payload.revisionId')) WHERE semantic_format='legacy-story-accept-v1';
` };
