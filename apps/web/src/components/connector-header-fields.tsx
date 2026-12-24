import { Field, TextInput } from "@opengeni/react/ui/field";

export type Header = { name: string; value: string };

/** What is missing or wrong in a header someone typed, or undefined. */
export function headerIssue(header: Header): string | undefined {
  if (!header.name.trim()) return "Give the header a name, such as Authorization.";
  if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u.test(header.name.trim()))
    return "A header name has only letters, digits and dashes.";
  if (!header.value.trim()) return "Paste the key.";
  return undefined;
}

/** One request header with a secret value: a connector's key. */
export function HeaderFields({
  header,
  onChange,
  error,
}: {
  header: Header;
  onChange: (next: Header) => void;
  error?: string | undefined;
}) {
  return (
    <>
      <Field label="Header" hint="Sent to the server with every request.">
        <TextInput
          value={header.name}
          onChange={(event) => onChange({ ...header, name: event.target.value })}
          placeholder="Authorization"
          mono
          suppressAutofill
        />
      </Field>
      <Field label="Value" error={error} hint="Stored encrypted. Nobody can read it back.">
        <TextInput
          type="password"
          value={header.value}
          onChange={(event) => onChange({ ...header, value: event.target.value })}
          placeholder="Bearer …"
          autoComplete="off"
          suppressAutofill
        />
      </Field>
    </>
  );
}
