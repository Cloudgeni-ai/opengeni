-- deployment-mode: rolling
-- Validate the vault source checks 1936 widened NOT VALID, in their own
-- transaction so the scan holds only the lighter VALIDATE lock. Every
-- existing row already passed the narrower checks these replace.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

ALTER TABLE vaults VALIDATE CONSTRAINT vaults_source_check;
ALTER TABLE vaults VALIDATE CONSTRAINT vaults_provider_shape;
