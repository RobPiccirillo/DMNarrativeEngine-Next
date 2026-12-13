export const migration={ version:11,name:'shadow-remainder-proof-currentness',sql:`
ALTER TABLE shadow_verifications ADD COLUMN remainder_digest TEXT CHECK(remainder_digest IS NULL OR length(remainder_digest)=64);
` };
