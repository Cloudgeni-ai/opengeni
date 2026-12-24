export function ReviewFact({
  label,
  value,
  mono = false,
}: {
  label: string;
  value: string;
  mono?: boolean;
}) {
  return (
    <div className="min-w-0">
      <dt className="font-medium text-fg-subtle">{label}</dt>
      <dd
        className={
          mono
            ? "mt-1 break-all font-mono text-2xs text-fg-muted"
            : "mt-1 break-words text-fg-muted"
        }
      >
        {value}
      </dd>
    </div>
  );
}
