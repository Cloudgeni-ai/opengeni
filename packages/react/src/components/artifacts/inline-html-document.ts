import { VISUALIZATION_CSS, VISUALIZATION_HELPERS } from "./visualization-assets.gen";
import { VISUALIZATION_ICONS_SCRIPT } from "./visualization-icons.gen";

/**
 * Whether a fragment uses the host-provided Lucide icons (`data-lucide`
 * placeholders or the `lucide` global). Only those documents carry the icon
 * library, which is far larger than the rest of the helpers.
 */
export function inlineHtmlUsesIcons(fragment: string): boolean {
  return /lucide/iu.test(fragment);
}

/**
 * Conversation styling/helpers only. Rendering and tool transport remain in the Site frame.
 *
 * The helpers and their libraries (Floating UI for tooltips, Lucide for icons)
 * are inlined from version-pinned npm packages, so the stock document makes no
 * third-party request; only HTML the agent wrote may name one.
 *
 * The height reporter sits right after the fragment, before the helpers: a
 * parser-inserted script runs only after the stylesheets above it (a
 * fragment's Google Fonts `<link>`) and the fragment's own blocking scripts,
 * so its first report means the content can paint, and it never waits on the
 * helpers' scripts. The host shows its loading surface until that report
 * (bounded, see `ArtifactSandbox`).
 */
export function inlineHtmlDocument(fragment: string): string {
  return (
    '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>' +
    VISUALIZATION_CSS +
    "</style><style>html,body{margin:0;min-height:0}body{padding:16px;box-sizing:border-box}</style></head><body>" +
    fragment +
    `<script>
(()=>{
  window.addEventListener('message',event=>{
    if(event.source!==parent||event.data?.type!=='opengeni.preview.theme')return;
    if(event.data.theme==='light'||event.data.theme==='dark')document.documentElement.style.colorScheme=event.data.theme;
    previous=0;resize();
  });
  let previous=0;
  const resize=()=>{const height=Math.ceil(document.body.getBoundingClientRect().height);if(height!==previous){previous=height;parent.postMessage({type:'opengeni.preview.height',height},'*')}};
  new ResizeObserver(resize).observe(document.body);resize();
})();
</script>` +
    (inlineHtmlUsesIcons(fragment) ? VISUALIZATION_ICONS_SCRIPT : "") +
    VISUALIZATION_HELPERS +
    "</body></html>"
  );
}
