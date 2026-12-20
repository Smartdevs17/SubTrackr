DROP TABLE IF EXISTS renewal_email_deliveries;
DROP TABLE IF EXISTS guest_access_links;
DROP TABLE IF EXISTS user_subscriptions;
DROP TABLE IF EXISTS email_verification_tokens;

DROP INDEX IF EXISTS idx_users_email_lower;

ALTER TABLE users
  DROP COLUMN IF EXISTS email_verified_at,
  DROP COLUMN IF EXISTS email_reminders_enabled,
  DROP COLUMN IF EXISTS region,
  DROP COLUMN IF EXISTS password_hash;
