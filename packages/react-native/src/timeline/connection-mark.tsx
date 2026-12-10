/* ----------------------------------------------------------------------------
   A connection's mark on native, as the web LogoTile draws it: the service's
   real logo on a light plate in both themes, or its letters only when there
   is no logo or it fails to load. Logos are found the same way as on the web
   (@opengeni/react/app/lib/connection-logos): the catalog entry's own logo,
   then its service's, then its site icon. A remote logo that isn't plainly a
   raster image is fetched first and drawn by the type found in its bytes; an
   SVG only when passive (see ../passive-svg).
   -------------------------------------------------------------------------- */
import { connectionLogos, type ConnectionLogos } from "@opengeni/react/app/lib/connection-logos";
import type { CapabilityCatalogItem } from "@opengeni/sdk";
import { useEffect, useState } from "react";
import { Image, Text, View } from "react-native";
import { SvgCss } from "react-native-svg/css";
import { nativeImageSource, type NativeImageProxy } from "../image-proxy";
import { loadRemoteLogo, type RemoteLogo } from "../passive-svg";
import { fontStyle, useNativeTimelineTheme } from "./theme";

const SVG_DATA = "data:image/svg+xml,";

/** Where the app may load a logo from: the API that serves catalog assets. */
export interface ConnectionLogoHost {
  catalogAssetUrl(logoAssetPath: string | null): string | null;
}

function originOf(url: string | null): string | null {
  return url ? (/^(https?:\/\/[^/?#]+)/iu.exec(url)?.[1] ?? null) : null;
}

/**
 * The shared logo lookup for a native view. A logo loads from the package
 * itself, from the API serving catalog assets, or (a third party's logo or
 * site icon) through the API's image proxy once the app has a ticket (see
 * `useNativeImageProxy`); never straight from a third party.
 */
export function nativeConnectionLogos(
  catalog: readonly CapabilityCatalogItem[],
  host: Partial<ConnectionLogoHost> | null | undefined,
  proxy: NativeImageProxy | null = null,
): ConnectionLogos {
  const assetUrl = (path: string | null) =>
    typeof host?.catalogAssetUrl === "function" ? host.catalogAssetUrl(path) : null;
  const apiOrigin = originOf(assetUrl("catalog-assets/"));
  const logos = connectionLogos(catalog, assetUrl);
  return {
    forItem: (item, domain) => nativeImageSource(logos.forItem(item, domain), apiOrigin, proxy),
    forServer: (serverId, domain) =>
      nativeImageSource(logos.forServer(serverId, domain), apiOrigin, proxy),
    forDomain: (domain) => nativeImageSource(logos.forDomain(domain), apiOrigin, proxy),
  };
}

/** Bundled service marks only: for rows drawn without a catalog. */
export const bundledConnectionLogos = nativeConnectionLogos([], null);

export function connectionMonogram(label: string): string {
  const words = label.trim().split(/\s+/u).filter(Boolean);
  if (!words.length) return "?";
  if (words.length === 1) return words[0]!.slice(0, 2).toUpperCase();
  return (words[0]![0]! + words[1]![0]!).toUpperCase();
}

/**
 * A raster image by its address, including one the image proxy fetches
 * (`?url=…a.png&ticket=…`). Anything else is fetched to learn its type.
 */
function isRasterAddress(src: string): boolean {
  let address = src;
  try {
    address = decodeURIComponent(src);
  } catch {
    // Not percent-encoded as expected: judge it as written.
  }
  return (
    /\.(?:png|ico|jpe?g|gif|webp|bmp)(?:[?#&]|$)/iu.test(address) &&
    !/\.svg(?:[?#&]|$)/iu.test(address)
  );
}

/** A remote logo once fetched: undefined while loading. */
function useRemoteLogo(src: string | null): RemoteLogo | undefined {
  const [state, setState] = useState<{ src: string; logo: RemoteLogo } | null>(null);
  useEffect(() => {
    if (!src) return;
    let current = true;
    void loadRemoteLogo(src).then((logo) => {
      if (current) setState({ src, logo });
    });
    return () => {
      current = false;
    };
  }, [src]);
  return state?.src === src ? state.logo : undefined;
}

function svgXml(src: string): string | null {
  try {
    return decodeURIComponent(src.slice(SVG_DATA.length));
  } catch {
    return null;
  }
}

export function ConnectionMark({
  name,
  logo,
  size = 36,
}: {
  name: string;
  logo?: string | null | undefined;
  size?: number | undefined;
}) {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  // Keyed by source, so a new logo gets a fresh attempt after a failure.
  const [failed, setFailed] = useState<string | null>(null);
  const xml = logo?.startsWith(SVG_DATA) ? svgXml(logo) : null;
  const candidate =
    logo && failed !== logo && (xml !== null || !logo.startsWith(SVG_DATA)) ? logo : null;
  // Inline marks and plain raster addresses draw at once; others once fetched.
  const direct =
    candidate !== null &&
    (xml !== null || candidate.startsWith("data:") || isRasterAddress(candidate));
  const remote = useRemoteLogo(candidate !== null && !direct ? candidate : null);
  const remoteSvg = remote && "svg" in remote ? remote.svg : null;
  const shown = direct || remote ? candidate : null;
  const fail = () => setFailed(logo ?? null);
  const mark = Math.round(size * 0.6);
  const letters = (
    <Text style={{ ...fontStyle(theme, 600), fontSize: 12, color: c["fg-muted"] }}>
      {connectionMonogram(name)}
    </Text>
  );
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      testID={shown ? "connection-logo" : "connection-monogram"}
      style={{
        width: size,
        height: size,
        borderRadius: theme.radius.md,
        borderWidth: 1,
        borderColor: c.border,
        // Brand marks are drawn for light backgrounds: a light plate in both themes.
        backgroundColor: shown ? (theme.scheme === "dark" ? c.fg : c["surface-1"]) : c["surface-1"],
        alignItems: "center",
        justifyContent: "center",
        overflow: "hidden",
      }}
    >
      {!shown ? (
        letters
      ) : (xml ?? remoteSvg) !== null ? (
        <SvgCss
          xml={(xml ?? remoteSvg)!}
          width={mark}
          height={mark}
          onError={fail}
          fallback={letters}
        />
      ) : (
        <Image
          source={{ uri: shown }}
          style={{ width: mark, height: mark }}
          resizeMode="contain"
          onError={fail}
        />
      )}
    </View>
  );
}
