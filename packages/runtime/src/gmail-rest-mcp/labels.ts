import { enumArg, optionalString, optionalStrings, requiredString } from "./arguments";
import { GmailRestInputError } from "./errors";

export function labelDefinition(
  args: Record<string, unknown>,
  requireName: boolean,
): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (requireName) body.name = requiredString(args.name, "name", 225);
  else if (args.name !== undefined) body.name = requiredString(args.name, "name", 225);
  for (const [key, values] of Object.entries({
    messageListVisibility: ["show", "hide"],
    labelListVisibility: ["labelShow", "labelShowIfUnread", "labelHide"],
  })) {
    const value = enumArg(args[key], key, values);
    if (value) body[key] = value;
  }
  if (args.color !== undefined) {
    if (!args.color || typeof args.color !== "object" || Array.isArray(args.color))
      throw new GmailRestInputError("color must be an object");
    const color = args.color as Record<string, unknown>,
      output: Record<string, string> = {};
    for (const key of ["textColor", "backgroundColor"]) {
      const value = optionalString(color[key], key, 7);
      if (value && !/^#[a-f0-9]{6}$/iu.test(value))
        throw new GmailRestInputError(
          "Label colors must be #RRGGBB values from Gmail's supported palette",
        );
      if (value) output[key] = value;
    }
    body.color = output;
  }
  if (!Object.keys(body).length)
    throw new GmailRestInputError("Supply at least one label field to change");
  return body;
}

export function labelChanges(args: Record<string, unknown>): {
  addLabelIds: string[];
  removeLabelIds: string[];
} {
  const addLabelIds = optionalStrings(args.addLabelIds, "addLabelIds"),
    removeLabelIds = optionalStrings(args.removeLabelIds, "removeLabelIds");
  if (!addLabelIds.length && !removeLabelIds.length)
    throw new GmailRestInputError("Supply addLabelIds or removeLabelIds");
  // Google permits manually applying TRASH and SPAM. Approval is resolved by
  // the shared policy, never a second provider-adapter permission layer.
  if (addLabelIds.some((id) => removeLabelIds.includes(id)))
    throw new GmailRestInputError("A label cannot be both added and removed");
  return { addLabelIds, removeLabelIds };
}
