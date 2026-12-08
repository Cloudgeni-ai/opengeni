-- deployment-mode: rolling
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
-- Rolling: only the three role comparisons and their messages change. The
-- signatures, owners and grants stay, the previous release calls both
-- functions the same way, and nothing it relies on is refused that was
-- accepted before.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

DO $patch$
DECLARE
  signature text;
  definition text;
  anchor text;
  replacement text;
  expected integer;
  found integer;
BEGIN
  -- Resolve in this deployment's own data schema, as 0995 does: a
  -- dedicated-schema migration run also carries `public` on its search path.
  FOR signature, anchor, replacement, expected IN SELECT s, a, r, n FROM (VALUES
    -- Invitation: an admin may invite a member or an admin.
    ('create_organization_invitation_v2(jsonb)',
     $a$IF actor.role = 'admin' AND requested_role <> 'member' THEN$a$,
     $r$IF actor.role = 'admin' AND requested_role = 'owner' THEN$r$, 1),
    ('create_organization_invitation_v2(jsonb)',
     $a$'administrators may invite members only'$a$,
     $r$'administrators may not invite owners'$r$, 1),
    -- The same rule in the command's own invite branch and in change_role.
    ('organization_membership_command_0263(jsonb)',
     $a$OR (actor.role = 'admin' AND requested_role <> 'member')$a$,
     $r$OR (actor.role = 'admin' AND requested_role = 'owner')$r$, 2),
    -- Revocation: an admin may revoke a member or an admin invitation.
    ('organization_membership_command_0263(jsonb)',
     $a$IF actor.role = 'admin' AND invitation.role <> 'member' THEN$a$,
     $r$IF actor.role = 'admin' AND invitation.role = 'owner' THEN$r$, 1),
    ('organization_membership_command_0263(jsonb)',
     $a$'administrators may revoke member invitations only'$a$,
     $r$'administrators may not revoke owner invitations'$r$, 1)
  ) AS patches(s, a, r, n) LOOP
    definition := pg_catalog.pg_get_functiondef(pg_catalog.to_regprocedure(
      pg_catalog.quote_ident(pg_catalog.current_schema()) || '.' || signature
    ));
    IF definition IS NULL THEN
      RAISE EXCEPTION '% is missing', signature USING ERRCODE = '55000';
    END IF;
    found := (length(definition) - length(replace(definition, anchor, ''))) / length(anchor);
    IF found <> expected THEN
      RAISE EXCEPTION 'admin role anchor changed in %: % (expected %, found %)',
        signature, anchor, expected, found;
    END IF;
    EXECUTE replace(definition, anchor, replacement);
  END LOOP;

  -- The rule that an admin acts only on members must still be there: it is
  -- what keeps an admin from demoting, suspending or removing another admin.
  definition := pg_catalog.pg_get_functiondef(pg_catalog.to_regprocedure(
    pg_catalog.quote_ident(pg_catalog.current_schema())
      || '.organization_membership_command_0263(jsonb)'
  ));
  IF position($a$actor.role = 'admin' AND target.role <> 'member' THEN$a$ IN definition) = 0 THEN
    RAISE EXCEPTION 'organization_membership_command_0263(jsonb) no longer limits admins to members';
  END IF;
END
$patch$;
