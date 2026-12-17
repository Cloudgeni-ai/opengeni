import type { ReactElement } from "react";

import { cn } from "../lib/cn";

/*
 * The AWS, Azure and Google Cloud marks, drawn as simple shapes in each
 * brand's colors (no bitmap assets). Shared by Settings > Cloud identities,
 * Secrets and the agent page's Can use, so a cloud has one logo everywhere.
 */

/** AWS: the wordmark and its orange smile on the brand's dark blue. */
export function AwsMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={cn("size-full", className)} fill="none">
      <text
        x="12"
        y="13.2"
        // The wordmark takes the theme's ink: dark on light, light on dark.
        className="fill-og-fg"
        fontFamily="Arial, Helvetica, sans-serif"
        fontSize="11"
        fontWeight="700"
        letterSpacing="-0.3"
        textAnchor="middle"
      >
        aws
      </text>
      <path
        d="M4 16.4c5 2.9 11 2.9 16 0"
        stroke="#FF9900"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
      <path
        d="M17.8 15.2l2.5.9-.7 2.5"
        stroke="#FF9900"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** Azure: the blue A of two slanted shapes. */
export function AzureMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={cn("size-full", className)} fill="none">
      <path d="M9.3 3h5L8.2 21H2.6z" fill="#0A5BB8" />
      <path d="M14.6 9.2 21.4 21H9.9l4.2-3.8h3.1l-4-5.4z" fill="#1E90E6" />
    </svg>
  );
}

/** Google Cloud: a cloud outline in the four Google colors. */
export function GoogleCloudMark({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden="true"
      className={cn("size-full", className)}
      fill="none"
      strokeWidth="2.2"
      strokeLinecap="round"
    >
      <path d="M17.5 10.2a5.9 5.9 0 0 0-11 -.6" stroke="#EA4335" />
      <path d="M17.5 10.2a3.9 3.9 0 0 1 .5 7.8" stroke="#4285F4" />
      <path d="M18 18H6.3" stroke="#34A853" />
      <path d="M6.3 18a4.2 4.2 0 0 1 .2-8.4" stroke="#FBBC05" />
    </svg>
  );
}

export type CloudMarkId = "aws" | "azure" | "gcp";

const CLOUD_MARKS: Record<CloudMarkId, () => ReactElement> = {
  aws: () => <AwsMark />,
  azure: () => <AzureMark />,
  gcp: () => <GoogleCloudMark />,
};

/** A cloud's mark by id. */
export function CloudMark({ cloud }: { cloud: CloudMarkId }) {
  return CLOUD_MARKS[cloud]();
}
