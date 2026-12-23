import type { Plugin } from "vite";

const PRELOAD_HELPER_ID = "\0vite/preload-helper.js";

/** Vite's scan of every `<link>` in the page, run once for each file a lazy import needs. */
const LINK_SCAN =
  /for\s*\(let i = links\.length - 1; i >= 0; i--\)\s*\{\s*const link = links\[i\];\s*if \(link\.href === dep && \(!isCss \|\| link\.rel === "stylesheet"\)\)\s*return;\s*\}/;
const LINK_COLLECTION = /const links = document\.getElementsByTagName\("link"\);/;

/**
 * Vite's preload helper with one lookup of the page's links per lazy import,
 * instead of a scan of all of them for every file. The answer is the same:
 * the helper runs synchronously, and the links it adds itself are already in
 * its `seen` record.
 */
export function withPreloadLinkLookup(code: string): string {
  if (!LINK_COLLECTION.test(code) || !LINK_SCAN.test(code)) {
    throw new Error(
      "Vite's preload helper changed: check whether it still scans every <link> for each file, then update or remove vite-preload-link-lookup.ts.",
    );
  }
  return code
    .replace(
      LINK_COLLECTION,
      `let linkHrefs;
		const linkLookup = () => {
			if (linkHrefs) return linkHrefs;
			linkHrefs = { all: new Set(), stylesheets: new Set() };
			for (const link of document.getElementsByTagName("link")) {
				const href = link.href;
				linkHrefs.all.add(href);
				if (link.rel === "stylesheet") linkHrefs.stylesheets.add(href);
			}
			return linkHrefs;
		};`,
    )
    .replace(LINK_SCAN, "if (linkLookup()[isCss ? 'stylesheets' : 'all'].has(dep)) return;");
}

/** Build only: the dev server serves modules without the preload helper's lists. */
export function preloadLinkLookupPlugin(): Plugin {
  let transformed = false;
  return {
    name: "opengeni-preload-link-lookup",
    apply: "build",
    buildStart() {
      transformed = false;
    },
    transform: {
      filter: { id: /^\0vite\/preload-helper\.js$/ },
      handler(code, id) {
        if (id !== PRELOAD_HELPER_ID) return null;
        transformed = true;
        return { code: withPreloadLinkLookup(code), map: null };
      },
    },
    generateBundle() {
      if (!transformed) {
        this.error(
          `${PRELOAD_HELPER_ID.slice(1)} was not part of the build; update vite-preload-link-lookup.ts.`,
        );
      }
    },
  };
}
