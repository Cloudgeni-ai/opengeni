-- deployment-mode: rolling
-- contract-step: nothing is revoked, dropped or renamed. "revoke" below is only the wording of invitation exception messages; both functions keep their signatures, owners and grants, and the previous release calls them unchanged.
-- An organization admin can now make another person an admin: invite someone
-- as an admin, change a member's role to admin, and revoke a pending admin
-- invitation. Until now an admin could invite and manage members only, so
-- every new admin needed an owner.
--
-- What stays owner-only: making someone an owner (by invitation or role
-- change), revoking an owner invitation, and every action on a person who is
-- already an admin or owner (role change, suspension, removal). An admin can
-- therefore grant the admin role but cannot take it away again. The
-- last-active-owner rule, the revision check, receipts and lifecycle events
-- are unchanged.
--
-- A new invitation replaces the pending invitations for the same person. That
-- replacement never looked at the role it replaced, so an admin inviting
-- someone as a member could already cancel a pending owner invitation, and
-- admin invitations would have widened that. An admin's invitation is now
-- refused while an owner invitation for that person is pending and unexpired
-- (an expired one can no longer be accepted, so replacing it takes nothing
-- away). Owners replace any invitation as before.
--
-- Rolling: only the three role comparisons, their messages and the owner
-- invitation check change. The signatures, owners and grants stay and the
-- previous release calls both functions the same way. The one request it
-- could make that is now refused is an admin's member invitation for a person
-- with a pending owner invitation, which it reports like any other refusal.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

DO $patch$
DECLARE
  signature text := 'create_organization_invitation_v2(jsonb)';
  definition text;
  anchor text;
BEGIN
  -- Resolve in this deployment's own data schema, as 0995 does: a
  -- dedicated-schema migration run also carries `public` on its search path.
  definition := pg_catalog.pg_get_functiondef(pg_catalog.to_regprocedure(
    pg_catalog.quote_ident(pg_catalog.current_schema()) || '.' || signature
  ));
  IF definition IS NULL THEN
    RAISE EXCEPTION '% is missing', signature USING ERRCODE = '55000';
  END IF;

  -- An admin may invite a member or an admin.
  anchor := $a$IF actor.role = 'admin' AND requested_role <> 'member' THEN$a$;
  IF (length(definition) - length(replace(definition, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'admin role anchor changed in %: %', signature, anchor;
  END IF;
  definition := replace(definition, anchor, $r$IF actor.role = 'admin' AND requested_role = 'owner' THEN$r$);
  anchor := $a$'administrators may invite members only'$a$;
  IF (length(definition) - length(replace(definition, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'admin role anchor changed in %: %', signature, anchor;
  END IF;
  definition := replace(definition, anchor, $r$'administrators may not invite owners'$r$);

  -- An admin's invitation never replaces a pending owner invitation. The check
  -- goes in after the last existing refusal, directly before the statement
  -- that retires the pending invitations for the same person.
  anchor := $a$'inactive organization membership cannot be re-invited'
      USING ERRCODE = '55000';
  END IF;$a$;
  IF (length(definition) - length(replace(definition, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'admin role anchor changed in %: %', signature, anchor;
  END IF;
  definition := replace(definition, anchor, $r$'inactive organization membership cannot be re-invited'
      USING ERRCODE = '55000';
  END IF;
  IF actor.role = 'admin' AND EXISTS (
    SELECT 1 FROM organization_membership_invitations pending_owner
    WHERE pending_owner.account_id = account_id_value
      AND pending_owner.status = 'pending'
      AND pending_owner.role = 'owner'
      AND pending_owner.expires_at > now_value
      AND (
        pending_owner.target_email = target_email_value
        OR (target_subject IS NOT NULL AND pending_owner.target_subject_id = target_subject)
      )
  ) THEN
    RAISE EXCEPTION 'administrators may not replace a pending owner invitation'
      USING ERRCODE = '42501';
  END IF;$r$);

  EXECUTE definition;
END
$patch$;

DO $patch$
DECLARE
  signature text := 'organization_membership_command_0263(jsonb)';
  definition text;
  anchor text;
BEGIN
  -- Resolve in this deployment's own data schema, as 0995 does: a
  -- dedicated-schema migration run also carries `public` on its search path.
  definition := pg_catalog.pg_get_functiondef(pg_catalog.to_regprocedure(
    pg_catalog.quote_ident(pg_catalog.current_schema()) || '.' || signature
  ));
  IF definition IS NULL THEN
    RAISE EXCEPTION '% is missing', signature USING ERRCODE = '55000';
  END IF;

  -- The same rule in the command's own invite branch and in change_role.
  anchor := $a$OR (actor.role = 'admin' AND requested_role <> 'member')$a$;
  IF (length(definition) - length(replace(definition, anchor, ''))) / length(anchor) <> 2 THEN
    RAISE EXCEPTION 'admin role anchor changed in %: %', signature, anchor;
  END IF;
  definition := replace(definition, anchor, $r$OR (actor.role = 'admin' AND requested_role = 'owner')$r$);

  -- An admin may revoke a member or an admin invitation.
  anchor := $a$IF actor.role = 'admin' AND invitation.role <> 'member' THEN$a$;
  IF (length(definition) - length(replace(definition, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'admin role anchor changed in %: %', signature, anchor;
  END IF;
  definition := replace(definition, anchor, $r$IF actor.role = 'admin' AND invitation.role = 'owner' THEN$r$);
  anchor := $a$'administrators may revoke member invitations only'$a$;
  IF (length(definition) - length(replace(definition, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'admin role anchor changed in %: %', signature, anchor;
  END IF;
  definition := replace(definition, anchor, $r$'administrators may not revoke owner invitations'$r$);

  -- The command's invite branch keeps a pending owner invitation too.
  anchor := $a$'inactive organization membership cannot be re-invited'
          USING ERRCODE = '55000';
      END IF;$a$;
  IF (length(definition) - length(replace(definition, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'admin role anchor changed in %: %', signature, anchor;
  END IF;
  definition := replace(definition, anchor, $r$'inactive organization membership cannot be re-invited'
          USING ERRCODE = '55000';
      END IF;
      IF actor.role = 'admin' AND EXISTS (
        SELECT 1 FROM organization_membership_invitations pending_owner
        WHERE pending_owner.account_id = account_id_value
          AND pending_owner.target_subject_id = target_subject
          AND pending_owner.status = 'pending'
          AND pending_owner.role = 'owner'
          AND pending_owner.expires_at > now_value
      ) THEN
        RAISE EXCEPTION 'administrators may not replace a pending owner invitation'
          USING ERRCODE = '42501';
      END IF;$r$);

  -- The rule that an admin acts only on members must still be there: it is
  -- what keeps an admin from demoting, suspending or removing another admin.
  anchor := $a$actor.role = 'admin' AND target.role <> 'member' THEN$a$;
  IF position(anchor IN definition) = 0 THEN
    RAISE EXCEPTION '% no longer limits admins to members', signature;
  END IF;

  EXECUTE definition;
END
$patch$;
