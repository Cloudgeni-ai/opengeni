/* ----------------------------------------------------------------------------
   A connection's mark on native, as the web LogoTile draws it: the service's
   real logo on a light plate in both themes, or its letters only when there
   is no logo or it fails to load. Logos are found the same way as on the web
   (@opengeni/react/app/lib/connection-logos): the catalog entry's own logo,
   then its service's, then its site icon.
   -------------------------------------------------------------------------- */
import { connectionLogos, type ConnectionLogos } from "@opengeni/react/app/lib/connection-logos";
import type { CapabilityCatalogItem } from "@opengeni/sdk";
import { useState } from "react";
import { Image, Text, View } from "react-native";
import { SvgCss, SvgCssUri } from "react-native-svg/css";
import { fontStyle, useNativeTimelineTheme } from "./theme";

const SVG_DATA = "data:image/svg+xml,";

/** Where the app may load a logo from: the API that serves catalog assets. */
export interface ConnectionLogoHost {
  catalogAssetUrl(logoAssetPath: string | null): string | null;
}

function originOf(url: string | null): string | null {
  if (!url) return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/**
 * The shared logo lookup for a native view. The app has no image proxy, so a
 * logo loads only from the package itself or from the API serving catalog
 * assets, never straight from a third party.
 */
export function nativeConnectionLogos(
  catalog: readonly CapabilityCatalogItem[],
  host: Partial<ConnectionLogoHost> | null | undefined,
): ConnectionLogos {
  const assetUrl = (path: string | null) =>
    typeof host?.catalogAssetUrl === "function" ? host.catalogAssetUrl(path) : null;
  const apiOrigin = originOf(assetUrl("catalog-assets/"));
  const loadable = (src: string | null): string | null =>
    src && (src.startsWith("data:image/") || (apiOrigin !== null && originOf(src) === apiOrigin))
      ? src
      : null;
  const logos = connectionLogos(catalog, assetUrl);
  return {
    forItem: (item, domain) => loadable(logos.forItem(item, domain)),
    forServer: (serverId, domain) => loadable(logos.forServer(serverId, domain)),
    forDomain: (domain) => loadable(logos.forDomain(domain)),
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
  const shown =
    logo && failed !== logo && (xml !== null || !logo.startsWith(SVG_DATA)) ? logo : null;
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
      ) : xml !== null ? (
        <SvgCss xml={xml} width={mark} height={mark} onError={fail} fallback={letters} />
      ) : /\.svg(?:[?#]|$)/iu.test(shown) ? (
        <SvgCssUri uri={shown} width={mark} height={mark} onError={fail} />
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
