\timing on
CREATE TEMP TABLE src AS SELECT * FROM vectors TABLESAMPLE SYSTEM (0.5) REPEATABLE (3) LIMIT 2000;
UPDATE src SET chunk_index = chunk_index + 1000;
CREATE TABLE vec_noidx (LIKE vectors INCLUDING DEFAULTS); ALTER TABLE vec_noidx ADD PRIMARY KEY (account_id, entry_id, revision_id, chunk_index);
BEGIN; INSERT INTO vec_noidx SELECT * FROM src; ROLLBACK;
BEGIN; INSERT INTO vec_noidx SELECT * FROM src; ROLLBACK;
BEGIN; INSERT INTO vectors SELECT * FROM src; ROLLBACK;
UPDATE src SET chunk_index = chunk_index + 1000;
BEGIN; INSERT INTO vectors SELECT * FROM src; ROLLBACK;
DROP TABLE vec_noidx;
