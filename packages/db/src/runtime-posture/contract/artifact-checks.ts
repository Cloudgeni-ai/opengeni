import {
  AUTOMATIC_SESSION_TITLE_FANOUT_MIGRATION_ROUTINE,
  AUTOMATIC_SESSION_TITLE_FANOUT_OUTBOX_TABLE,
  AUTOMATIC_SESSION_TITLE_POLICY_TRIGGER_ROUTINE,
} from "../authority-routines";
import {
  ARTIFACT_AUTHORIZATION_CAPABILITY_ROUTINES,
  ARTIFACT_LIVE_TICKET_CAPABILITY_ROUTINES,
  ARTIFACT_LIVE_TICKET_INTERNAL_ROUTINES,
  ARTIFACT_MATERIALIZER_CAPABILITY_ROUTINES,
  ARTIFACT_OUTBOX_CAPABILITY_ROUTINES,
  AUTOMATIC_SESSION_TITLE_FANOUT_RUNTIME_ROUTINES,
} from "../runtime-routines";
import type { ContractContext } from "./context";

/** The editable artifact live outbox. */
export function checkArtifactOutbox({ posture, violations, tableByName }: ContractContext): void {
  const artifactOutbox = tableByName.get("editable_artifact_live_outbox");
  if (artifactOutbox) {
    if (!artifactOutbox.artifactOutboxDispatcherPolicy) {
      violations.push("table editable_artifact_live_outbox lacks its owner dispatcher RLS policy");
    }
    for (const expectedRoutine of ARTIFACT_OUTBOX_CAPABILITY_ROUTINES) {
      const matches = posture.privateRoutines.filter((routine) => routine.name === expectedRoutine);
      if (matches.length !== 1) {
        violations.push(`artifact outbox capability ${expectedRoutine} is missing or ambiguous`);
        continue;
      }
      const routine = matches[0]!;
      if (!routine.securityDefiner) {
        violations.push(`artifact outbox capability ${routine.name} is not SECURITY DEFINER`);
      }
      if (routine.owner !== artifactOutbox.owner) {
        violations.push(
          `artifact outbox capability ${routine.name} owner ${routine.owner} does not match table owner ${artifactOutbox.owner}`,
        );
      }
      if (routine.execute) {
        violations.push(
          `generic runtime role has forbidden global artifact outbox capability ${routine.name}`,
        );
      }
    }
  }
}

/** The automatic title fan-out outbox and its routines. */
export function checkAutomaticTitleFanout({
  posture,
  violations,
  expectedRole,
}: ContractContext): void {
  const automaticTitleFanoutOutboxes = posture.privateTables.filter(
    (table) => table.name === AUTOMATIC_SESSION_TITLE_FANOUT_OUTBOX_TABLE,
  );
  const automaticTitleFanoutRoutineNames = new Set<string>([
    ...AUTOMATIC_SESSION_TITLE_FANOUT_RUNTIME_ROUTINES,
    AUTOMATIC_SESSION_TITLE_FANOUT_MIGRATION_ROUTINE,
    AUTOMATIC_SESSION_TITLE_POLICY_TRIGGER_ROUTINE,
  ]);
  const automaticTitleFanoutCatalogPresent = posture.privateRoutines.some((routine) =>
    automaticTitleFanoutRoutineNames.has(routine.name),
  );
  if (automaticTitleFanoutCatalogPresent && automaticTitleFanoutOutboxes.length !== 1) {
    violations.push(
      `automatic session title fanout private outbox ${AUTOMATIC_SESSION_TITLE_FANOUT_OUTBOX_TABLE} is missing or ambiguous`,
    );
  }
  const automaticTitleFanoutOutbox = automaticTitleFanoutOutboxes[0];
  if (automaticTitleFanoutOutbox) {
    if (automaticTitleFanoutOutbox.owner === expectedRole) {
      violations.push(
        `runtime role owns private automatic session title fanout outbox ${automaticTitleFanoutOutbox.name}`,
      );
    }
    if (!automaticTitleFanoutOutbox.rlsEnabled) {
      violations.push(
        `private automatic session title fanout outbox ${automaticTitleFanoutOutbox.name} does not ENABLE RLS`,
      );
    }
    if (!automaticTitleFanoutOutbox.rlsForced) {
      violations.push(
        `private automatic session title fanout outbox ${automaticTitleFanoutOutbox.name} does not FORCE RLS`,
      );
    }
    if (!automaticTitleFanoutOutbox.rlsActive) {
      violations.push(
        `private automatic session title fanout outbox ${automaticTitleFanoutOutbox.name} has inactive RLS for runtime role`,
      );
    }
    if ((automaticTitleFanoutOutbox.policyCount ?? 0) < 1) {
      violations.push(
        `private automatic session title fanout outbox ${automaticTitleFanoutOutbox.name} has no RLS policy`,
      );
    }
    const directPrivileges = [
      ["SELECT", automaticTitleFanoutOutbox.select],
      ["INSERT", automaticTitleFanoutOutbox.insert],
      ["UPDATE", automaticTitleFanoutOutbox.update],
      ["DELETE", automaticTitleFanoutOutbox.delete],
    ].filter(([, granted]) => granted);
    if (directPrivileges.length > 0) {
      violations.push(
        `runtime role has forbidden direct privileges on private table ${automaticTitleFanoutOutbox.name}: ${directPrivileges.map(([privilege]) => privilege).join(", ")}`,
      );
    }
    for (const expectedRoutine of AUTOMATIC_SESSION_TITLE_FANOUT_RUNTIME_ROUTINES) {
      const matches = posture.privateRoutines.filter((routine) => routine.name === expectedRoutine);
      if (matches.length !== 1) {
        violations.push(
          `automatic session title fanout capability ${expectedRoutine} is missing or ambiguous`,
        );
        continue;
      }
      const routine = matches[0]!;
      if (!routine.securityDefiner) {
        violations.push(
          `automatic session title fanout capability ${routine.name} is not SECURITY DEFINER`,
        );
      }
      if (routine.owner !== automaticTitleFanoutOutbox.owner) {
        violations.push(
          `automatic session title fanout capability ${routine.name} owner ${routine.owner} does not match table owner ${automaticTitleFanoutOutbox.owner}`,
        );
      }
      if (!routine.execute) {
        violations.push(
          `runtime role lacks automatic session title fanout capability ${routine.name}`,
        );
      }
      if (routine.publicExecute) {
        violations.push(
          `PUBLIC has forbidden automatic session title fanout capability ${routine.name}`,
        );
      }
    }
    const enqueueMatches = posture.privateRoutines.filter(
      (routine) => routine.name === AUTOMATIC_SESSION_TITLE_FANOUT_MIGRATION_ROUTINE,
    );
    if (enqueueMatches.length !== 1) {
      violations.push(
        `automatic session title fanout migration helper ${AUTOMATIC_SESSION_TITLE_FANOUT_MIGRATION_ROUTINE} is missing or ambiguous`,
      );
    } else {
      const routine = enqueueMatches[0]!;
      if (routine.securityDefiner) {
        violations.push(
          `automatic session title fanout migration helper ${routine.name} must be SECURITY INVOKER`,
        );
      }
      if (routine.owner !== automaticTitleFanoutOutbox.owner) {
        violations.push(
          `automatic session title fanout migration helper ${routine.name} owner ${routine.owner} does not match table owner ${automaticTitleFanoutOutbox.owner}`,
        );
      }
      if (!routine.execute) {
        violations.push(
          `runtime role lacks rolling-compatible automatic session title fanout migration helper ${routine.name}`,
        );
      }
      if (routine.publicExecute) {
        violations.push(
          `PUBLIC has forbidden automatic session title fanout migration helper ${routine.name}`,
        );
      }
    }
    const policyTriggerMatches = posture.privateRoutines.filter(
      (routine) => routine.name === AUTOMATIC_SESSION_TITLE_POLICY_TRIGGER_ROUTINE,
    );
    if (policyTriggerMatches.length !== 1) {
      violations.push(
        `automatic session title policy trigger ${AUTOMATIC_SESSION_TITLE_POLICY_TRIGGER_ROUTINE} is missing or ambiguous`,
      );
    } else {
      const routine = policyTriggerMatches[0]!;
      if (routine.securityDefiner) {
        violations.push(
          `automatic session title policy trigger ${routine.name} must be SECURITY INVOKER`,
        );
      }
      if (routine.owner !== automaticTitleFanoutOutbox.owner) {
        violations.push(
          `automatic session title policy trigger ${routine.name} owner ${routine.owner} does not match table owner ${automaticTitleFanoutOutbox.owner}`,
        );
      }
      // A trigger fires whatever the writing role holds (1968), so only a
      // policy routine that is not a trigger function needs the grant.
      if (!routine.execute && routine.triggerCallable !== true) {
        violations.push(
          `runtime role lacks rolling-compatible automatic session title policy trigger ${routine.name}`,
        );
      }
      if (routine.publicExecute) {
        violations.push(
          `PUBLIC has forbidden automatic session title policy trigger ${routine.name}`,
        );
      }
    }
  }
}

/** Editable artifact materialization jobs and artifact authority. */
export function checkArtifactMaterialization({
  posture,
  options,
  violations,
  tableByName,
}: ContractContext): void {
  const artifactMaterializationJobs = tableByName.get("editable_artifact_materialization_jobs");
  if (artifactMaterializationJobs) {
    for (const tableName of [
      "editable_artifact_materialization_jobs",
      "editable_artifact_materialization_results",
      "editable_artifact_blob_refs",
      "editable_artifact_sequence_checkpoints",
      "editable_artifact_versions",
      "editable_artifact_idempotency_receipts",
    ]) {
      const table = tableByName.get(tableName);
      if (table && !table.artifactMaterializerPolicy) {
        violations.push(`table ${tableName} lacks its owner materializer RLS policy`);
      }
    }
    const notYetCreatedCapabilities = new Set(options.routinesCreatedByLaterMigrations ?? []);
    for (const expectedRoutine of ARTIFACT_MATERIALIZER_CAPABILITY_ROUTINES) {
      const matches = posture.privateRoutines.filter((routine) => routine.name === expectedRoutine);
      if (
        matches.length === 0 &&
        notYetCreatedCapabilities.has(expectedRoutine.slice(0, expectedRoutine.indexOf("(")))
      ) {
        continue;
      }
      if (matches.length !== 1) {
        violations.push(
          `artifact materializer capability ${expectedRoutine} is missing or ambiguous`,
        );
        continue;
      }
      const routine = matches[0]!;
      if (!routine.securityDefiner) {
        violations.push(`artifact materializer capability ${routine.name} is not SECURITY DEFINER`);
      }
      if (routine.owner !== artifactMaterializationJobs.owner) {
        violations.push(
          `artifact materializer capability ${routine.name} owner ${routine.owner} does not match table owner ${artifactMaterializationJobs.owner}`,
        );
      }
      if (routine.execute) {
        violations.push(
          `generic runtime role has forbidden global artifact materializer capability ${routine.name}`,
        );
      }
    }
  }
  const artifactAuthority = tableByName.get("editable_artifacts");
  if (artifactAuthority) {
    const matches = posture.privateRoutines.filter((routine) =>
      routine.name.startsWith("advance_editable_artifact_authorization_revision("),
    );
    if (matches.length !== 1) {
      violations.push(
        "editable artifact authorization revision capability is missing or ambiguous",
      );
    } else {
      const routine = matches[0]!;
      if (!routine.securityDefiner) {
        violations.push(
          `editable artifact authorization revision capability ${routine.name} is not SECURITY DEFINER`,
        );
      }
      if (routine.owner !== artifactAuthority.owner) {
        violations.push(
          `editable artifact authorization revision capability ${routine.name} owner ${routine.owner} does not match table owner ${artifactAuthority.owner}`,
        );
      }
    }
    for (const expectedRoutine of ARTIFACT_AUTHORIZATION_CAPABILITY_ROUTINES) {
      const capabilityMatches = posture.privateRoutines.filter(
        (routine) => routine.name === expectedRoutine,
      );
      if (capabilityMatches.length !== 1) {
        violations.push(
          `editable artifact authorization capability ${expectedRoutine} is missing or ambiguous`,
        );
        continue;
      }
      const routine = capabilityMatches[0]!;
      if (!routine.securityDefiner) {
        violations.push(
          `editable artifact authorization capability ${routine.name} is not SECURITY DEFINER`,
        );
      }
      if (routine.owner !== artifactAuthority.owner) {
        violations.push(
          `editable artifact authorization capability ${routine.name} owner ${routine.owner} does not match table owner ${artifactAuthority.owner}`,
        );
      }
      if (!routine.execute) {
        violations.push(
          `runtime role lacks editable artifact authorization capability ${routine.name}`,
        );
      }
    }
  }
}

/** Editable artifact live tickets. */
export function checkArtifactLiveTickets({
  posture,
  violations,
  tableByName,
}: ContractContext): void {
  const artifactLiveTickets = tableByName.get("editable_artifact_live_tickets");
  if (artifactLiveTickets) {
    for (const expectedRoutine of ARTIFACT_LIVE_TICKET_CAPABILITY_ROUTINES) {
      const matches = posture.privateRoutines.filter((routine) => routine.name === expectedRoutine);
      if (matches.length !== 1) {
        violations.push(
          `artifact live ticket capability ${expectedRoutine} is missing or ambiguous`,
        );
        continue;
      }
      const routine = matches[0]!;
      if (!routine.securityDefiner) {
        violations.push(`artifact live ticket capability ${routine.name} is not SECURITY DEFINER`);
      }
      if (routine.owner !== artifactLiveTickets.owner) {
        violations.push(
          `artifact live ticket capability ${routine.name} owner ${routine.owner} does not match table owner ${artifactLiveTickets.owner}`,
        );
      }
      if (!routine.execute) {
        violations.push(`runtime role lacks artifact live ticket capability ${routine.name}`);
      }
    }
    for (const internalRoutine of ARTIFACT_LIVE_TICKET_INTERNAL_ROUTINES) {
      const matches = posture.privateRoutines.filter((routine) => routine.name === internalRoutine);
      if (matches.length !== 1) {
        violations.push(
          `artifact live ticket internal routine ${internalRoutine} is missing or ambiguous`,
        );
        continue;
      }
      const routine = matches[0]!;
      if (!routine.securityDefiner) {
        violations.push(
          `artifact live ticket internal routine ${routine.name} is not SECURITY DEFINER`,
        );
      }
      if (routine.owner !== artifactLiveTickets.owner) {
        violations.push(
          `artifact live ticket internal routine ${routine.name} owner ${routine.owner} does not match table owner ${artifactLiveTickets.owner}`,
        );
      }
      if (routine.execute) {
        violations.push(`runtime role has forbidden ticket schema resolver ${routine.name}`);
      }
    }
  }
}
