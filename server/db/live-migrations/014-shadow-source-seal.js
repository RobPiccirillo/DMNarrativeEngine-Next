export const migration={ version:14,name:'verified-final-source-seal',sql:`
ALTER TABLE shadow_verifications ADD COLUMN source_seal TEXT CHECK(source_seal IS NULL OR json_valid(source_seal));
` };
