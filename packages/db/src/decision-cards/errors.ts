import type { DecisionCardConflict } from "@opengeni/contracts";

/** The card can't take this answer: it was answered, changed or withdrawn meanwhile. */
export class DecisionCardConflictError extends Error {
  readonly name = "DecisionCardConflictError";
  constructor(
    readonly reason: DecisionCardConflict["reason"],
    readonly cardId: string,
  ) {
    super(
      reason === "answered"
        ? "Someone already answered this card"
        : reason === "withdrawn"
          ? "The agent withdrew this card"
          : "The agent changed this card since you saw it",
    );
  }
}

/** The answer's id already belongs to another answer, so this one was not recorded. */
export class DecisionCardAnswerIdError extends Error {
  readonly name = "DecisionCardAnswerIdError";
  constructor() {
    super("This answer id was already used for another answer");
  }
}

/** The person is not one of the card's deciders, or can't see the card at all. */
export class DecisionCardNotFoundError extends Error {
  readonly name = "DecisionCardNotFoundError";
  constructor() {
    super("Decision card not found");
  }
}

/** A place named a card that is not in the person's stack, or sits in the other half of it. */
export class DecisionCardPlaceError extends Error {
  readonly name = "DecisionCardPlaceError";
}
