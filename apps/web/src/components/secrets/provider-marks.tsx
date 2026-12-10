import { ServerIcon } from "lucide-react";
import type { ReactElement } from "react";

import { LogoTile, type LogoTileSize } from "@opengeni/react/ui/logo-tile";
import { cn } from "@opengeni/react/app/lib/utils";

import { PROVIDERS, type VaultProviderId } from "./vault-providers";

/* ----------------------------------------------------------------------------
   Password manager marks, drawn as simple shapes in each brand's color (no
   bitmap assets), and the tile every Secrets page uses for a provider.
   -------------------------------------------------------------------------- */

/** The 1Password mark, drawn as a keyhole in a ring. */
export function OnePasswordMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={cn("size-full", className)} fill="none">
      <circle cx="12" cy="12" r="10.25" fill="#0572EC" />
      <circle cx="12" cy="12" r="6.6" stroke="#fff" strokeWidth="1.7" />
      <rect x="10.85" y="7.6" width="2.3" height="8.8" rx="1.15" fill="#fff" />
    </svg>
  );
}

/** Proton Pass: a violet tile with a rounded P. */
export function ProtonPassMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={cn("size-full", className)} fill="none">
      <defs>
        <linearGradient id="og-protonpass-fill" x1="3" y1="2" x2="21" y2="22">
          <stop offset="0" stopColor="#8A6CFF" />
          <stop offset="1" stopColor="#5B2EE8" />
        </linearGradient>
      </defs>
      <rect x="1.75" y="1.75" width="20.5" height="20.5" rx="6" fill="url(#og-protonpass-fill)" />
      <path
        d="M8.6 18V6.4h4.3a3.85 3.85 0 0 1 0 7.7H8.6"
        stroke="#fff"
        strokeWidth="2.1"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** Keeper: a yellow tile with a black K. */
export function KeeperMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={cn("size-full", className)} fill="none">
      <rect x="1.75" y="1.75" width="20.5" height="20.5" rx="5" fill="#FFC72C" />
      <path
        d="M8.4 6.5v11M15.6 6.5l-5.4 5.5 5.4 5.5"
        stroke="#111"
        strokeWidth="2.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** Bitwarden: a blue shield, its right half lit. */
export function BitwardenMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={cn("size-full", className)} fill="none">
      <rect x="1.75" y="1.75" width="20.5" height="20.5" rx="5" fill="#175DDC" />
      <path
        d="M6.6 5.6h10.8v6.6c0 3.4-2.9 5.4-5.4 6.4-2.5-1-5.4-3-5.4-6.4z"
        stroke="#fff"
        strokeWidth="1.6"
        strokeLinejoin="round"
      />
      <path d="M 12 7.2h3.8v5c0 2.3-1.8 3.8-3.8 4.7z" fill="#fff" />
    </svg>
  );
}

/** AWS: the wordmark and its orange smile on the brand's dark blue. */
export function AwsMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={cn("size-full", className)} fill="none">
      <text
        x="12"
        y="13.2"
        // The wordmark takes the theme's ink: dark on light, light on dark.
        className="fill-fg"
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

const MARKS: Partial<Record<VaultProviderId, () => ReactElement>> = {
  onepassword: () => <OnePasswordMark />,
  protonpass: () => <ProtonPassMark />,
  keeper: () => <KeeperMark />,
  bitwarden: () => <BitwardenMark />,
  awssecretsmanager: () => <AwsMark />,
  azurekeyvault: () => <AzureMark />,
  gcpsecretmanager: () => <GoogleCloudMark />,
};

/**
 * A provider's tile. Brands get their mark; your own vault service is not a
 * brand, so it gets a plain server glyph like any other non-brand object.
 */
export function ProviderTile({
  provider,
  size,
  labelled = true,
}: {
  provider: VaultProviderId;
  size?: LogoTileSize;
  /** Name the tile for screen readers; off when the name is already next to it. */
  labelled?: boolean;
}) {
  const extra = {
    ...(labelled ? { label: PROVIDERS[provider].name } : {}),
    ...(size ? { size } : {}),
  };
  return <LogoTile icon={MARKS[provider]?.() ?? <ServerIcon />} {...extra} />;
}
