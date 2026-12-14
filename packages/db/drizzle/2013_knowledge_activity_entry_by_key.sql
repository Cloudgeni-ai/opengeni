-- deployment-mode: rolling
-- Kept collection activity reads each entry by its primary key.
--
-- Every step of the kept activity (migration 1032) looks an entry up as
-- account_id=p_account AND id=<one id>. For an organization the table
-- statistics have not seen yet, account_id=p_account looks like one row, so
-- every index that starts with account_id looks as cheap as the key, and the
-- planner often took knowledge_entries_scope_idx (account_id, scope,
-- scope_workspace_id, scope_subject_id, id). That index cannot seek to an id,
-- so each lookup read the organization's whole range of it: a bulk import into
-- a new organization grew quadratically, and a newest-first list of
-- collections paid it once per collection.
--
-- Each lookup now asks for the id alone behind an OFFSET 0 fence, so the
-- primary key is the only index that can seek to it, and checks the
-- organization on the row above the fence (as 1032 already does for
-- knowledge_collection_activity's member index). Only statistics that say the
-- whole table is empty still make a full scan of another index look as cheap.
-- The functions return exactly what they returned before: ids are
-- globally unique, and the organization is still checked. Older binaries call
-- the same functions with the same arguments.
--
-- Each block patches one routine's source and checks, after every
-- replacement, that its anchor matched exactly once: each replacement adds one
-- comment ("By id only, ..."), which the routine did not have.
SET LOCAL lock_timeout = '5s';

-- The read: one step of a listed collection's chain of kept members.
DO $knowledge_entry_read_by_key$
DECLARE definition text;
  marker constant text := 'By id only, the organization checked above the fence';
BEGIN
  definition := pg_get_functiondef(format('%I.knowledge_entry_read(uuid,uuid,jsonb,jsonb)', current_schema())::regprocedure);
  IF strpos(definition, marker) <> 0 THEN
    RAISE EXCEPTION 'knowledge_entry_read already reads entries by id';
  END IF;
  definition := replace(definition, $a$      CROSS JOIN LATERAL (SELECT e.id,e.published_revision_id AS revision_id FROM knowledge_entries e
        WHERE e.account_id=p_account AND e.id=s.via_entry_id AND NOT e.archived AND knowledge_scope_visible(e)
          AND (NOT(p_request ? 'scope') OR e.scope=p_request->>'scope') OFFSET 0) e$a$, $r$      -- By id only, the organization checked above the fence: with it in the
      -- index condition, an organization the statistics have not seen makes an
      -- organization-led index look as cheap as the key.
      CROSS JOIN LATERAL (SELECT e.id,e.revision_id FROM (SELECT e.id,e.published_revision_id AS revision_id,e.account_id
        FROM knowledge_entries e WHERE e.id=s.via_entry_id AND NOT e.archived AND knowledge_scope_visible(e)
          AND (NOT(p_request ? 'scope') OR e.scope=p_request->>'scope') OFFSET 0) e WHERE e.account_id=p_account) e$r$);
  IF cardinality(string_to_array(definition, marker)) <> 2 THEN
    RAISE EXCEPTION 'knowledge_entry_read lookup % drifted', 1;
  END IF;
  EXECUTE definition;
END
$knowledge_entry_read_by_key$;

-- The maintenance every Knowledge write runs: a changed member, a collection
-- the change can move, a reset collection and each of its members, and a
-- raised collection offering to the collections above it.
DO $knowledge_collection_activity_refresh_by_key$
DECLARE definition text;
  marker constant text := 'By id only, the organization checked above the fence';
BEGIN
  definition := pg_get_functiondef(format('%I.knowledge_collection_activity_refresh(uuid,uuid[],uuid[],boolean)', current_schema())::regprocedure);
  IF strpos(definition, marker) <> 0 THEN
    RAISE EXCEPTION 'knowledge_collection_activity_refresh already reads entries by id';
  END IF;
  definition := replace(definition, $a$        CROSS JOIN LATERAL (SELECT e.id,e.published_revision_id AS revision_id FROM knowledge_entries e
          WHERE e.account_id=p_account AND e.id=c.id AND NOT e.archived OFFSET 0) e$a$, $r$        -- By id only, the organization checked above the fence.
        CROSS JOIN LATERAL (SELECT e.id,e.revision_id FROM (SELECT e.id,e.published_revision_id AS revision_id,e.account_id
          FROM knowledge_entries e WHERE e.id=c.id AND NOT e.archived OFFSET 0) e WHERE e.account_id=p_account) e$r$);
  IF cardinality(string_to_array(definition, marker)) <> 2 THEN
    RAISE EXCEPTION 'knowledge_collection_activity_refresh lookup % drifted', 1;
  END IF;
  definition := replace(definition, $a$        CROSS JOIN LATERAL (SELECT g.id FROM knowledge_entries g WHERE g.account_id=p_account AND g.id=a.group_id OFFSET 0) g$a$, $r$        -- By id only, the organization checked above the fence.
        CROSS JOIN LATERAL (SELECT g.id FROM (SELECT g.id,g.account_id FROM knowledge_entries g
          WHERE g.id=a.group_id OFFSET 0) g WHERE g.account_id=p_account) g$r$);
  IF cardinality(string_to_array(definition, marker)) <> 3 THEN
    RAISE EXCEPTION 'knowledge_collection_activity_refresh lookup % drifted', 2;
  END IF;
  definition := replace(definition, $a$          CROSS JOIN LATERAL (SELECT g.id FROM knowledge_entries g WHERE g.account_id=p_account AND g.id=c.id OFFSET 0) g$a$, $r$          -- By id only, the organization checked above the fence.
          CROSS JOIN LATERAL (SELECT g.id FROM (SELECT g.id,g.account_id FROM knowledge_entries g
            WHERE g.id=c.id OFFSET 0) g WHERE g.account_id=p_account) g$r$);
  IF cardinality(string_to_array(definition, marker)) <> 4 THEN
    RAISE EXCEPTION 'knowledge_collection_activity_refresh lookup % drifted', 3;
  END IF;
  definition := replace(definition, $a$          CROSS JOIN LATERAL (SELECT e.id FROM knowledge_entries e WHERE e.account_id=p_account AND e.id=l.entry_id
            AND e.published_revision_id=l.revision_id AND NOT e.archived OFFSET 0) e$a$, $r$          -- By id only, the organization checked above the fence.
          CROSS JOIN LATERAL (SELECT e.id FROM (SELECT e.id,e.account_id FROM knowledge_entries e WHERE e.id=l.entry_id
            AND e.published_revision_id=l.revision_id AND NOT e.archived OFFSET 0) e WHERE e.account_id=p_account) e$r$);
  IF cardinality(string_to_array(definition, marker)) <> 5 THEN
    RAISE EXCEPTION 'knowledge_collection_activity_refresh lookup % drifted', 4;
  END IF;
  definition := replace(definition, $a$          CROSS JOIN LATERAL (SELECT e.id,e.published_revision_id AS revision_id FROM knowledge_entries e
            WHERE e.account_id=p_account AND e.id=m.id AND NOT e.archived OFFSET 0) e$a$, $r$          -- By id only, the organization checked above the fence.
          CROSS JOIN LATERAL (SELECT e.id,e.revision_id FROM (SELECT e.id,e.published_revision_id AS revision_id,e.account_id
            FROM knowledge_entries e WHERE e.id=m.id AND NOT e.archived OFFSET 0) e WHERE e.account_id=p_account) e$r$);
  IF cardinality(string_to_array(definition, marker)) <> 6 THEN
    RAISE EXCEPTION 'knowledge_collection_activity_refresh lookup % drifted', 5;
  END IF;
  EXECUTE definition;
END
$knowledge_collection_activity_refresh_by_key$;

-- pg_get_functiondef keeps each function's owner, SECURITY DEFINER and
-- hardened search_path; CREATE OR REPLACE keeps its grants.
