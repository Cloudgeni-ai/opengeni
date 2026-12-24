import { Section } from "@opengeni/react/ui/section";
import { Skeleton } from "@opengeni/react/ui/skeleton";
import { Button } from "@opengeni/react/ui/button";

export function LoadingRows({ title }: { title: string }) {
  return (
    <Section title={title} aria-busy="true">
      {[0, 1, 2].map((key) => (
        <div key={key} className="flex flex-col gap-1.5 py-3">
          <Skeleton className="h-4 w-32" />
          <Skeleton className="h-3 w-56 max-w-full" />
        </div>
      ))}
    </Section>
  );
}

export function RetryButton({ onRetry }: { onRetry: () => void }) {
  return (
    <Button type="button" size="sm" variant="outline" onClick={onRetry}>
      Try again
    </Button>
  );
}
