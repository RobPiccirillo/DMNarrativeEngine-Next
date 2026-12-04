export const migration={
    version:5,
    name:'shadow-source-observations',
    sql:`
CREATE TABLE shadow_observations (
 campaign TEXT NOT NULL REFERENCES campaigns(id), ordinal INTEGER PRIMARY KEY AUTOINCREMENT,
 fingerprint TEXT NOT NULL, source_head TEXT, inventory TEXT NOT NULL, recorded_operations TEXT NOT NULL,
 notification_key TEXT NOT NULL, previous_fingerprint TEXT,
 UNIQUE(campaign,notification_key)
) STRICT;
CREATE INDEX shadow_observation_current ON shadow_observations(campaign,ordinal DESC);
CREATE TABLE shadow_verifications (
 campaign TEXT NOT NULL REFERENCES campaigns(id), ordinal INTEGER PRIMARY KEY AUTOINCREMENT,
 observation INTEGER NOT NULL REFERENCES shadow_observations(ordinal), core_digest TEXT NOT NULL, proof_digest TEXT NOT NULL
) STRICT;
CREATE INDEX shadow_verification_current ON shadow_verifications(campaign,ordinal DESC);
CREATE TRIGGER shadow_observation_immutable_update BEFORE UPDATE ON shadow_observations BEGIN SELECT RAISE(ABORT,'immutable-shadow-observation'); END;
CREATE TRIGGER shadow_observation_immutable_delete BEFORE DELETE ON shadow_observations BEGIN SELECT RAISE(ABORT,'immutable-shadow-observation'); END;
CREATE TRIGGER shadow_verification_immutable_update BEFORE UPDATE ON shadow_verifications BEGIN SELECT RAISE(ABORT,'immutable-shadow-verification'); END;
CREATE TRIGGER shadow_verification_immutable_delete BEFORE DELETE ON shadow_verifications BEGIN SELECT RAISE(ABORT,'immutable-shadow-verification'); END;
`,
};
