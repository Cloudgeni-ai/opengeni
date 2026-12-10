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
    "</style><style>html,body{margin:0;min-height:0}body{padding:16px;box-sizing:border-box}</style>" +
    FAILURE_REPORTER +
    "</head><body>" +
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

/**
 * Tells the host when the visual failed: a script error, a rejected promise
 * or a script that did not load, or a page still loading after 12 s (a CDN
 * that never answers; before the host's 15 s `FRAME_PAINT_TIMEOUT_MS`
 * reveals the frame), while the page shows nothing (no text, loaded image,
 * drawn SVG, media, controls, shadow DOM or painted box).
 * The host then shows its failure state with Retry instead of an empty frame,
 * and hides it again if the page draws something later; a visual that still
 * draws something stays as it is. Each load posts its state once, so a
 * re-created frame clears an earlier failure. It runs first, so it hears the
 * fragment's own errors.
 */
const FAILURE_REPORTER = `<script>
(()=>{
  let failed=false,shown,timer=0;
  const clear=color=>/^(transparent|rgba\\(0, 0, 0, 0\\))$/.test(color);
  const drawn=el=>{if(el.shadowRoot)return true;const box=el.getBoundingClientRect();if(!box.width||!box.height)return false;const style=getComputedStyle(el);return style.backgroundImage!=='none'||!clear(style.backgroundColor)||['Top','Right','Bottom','Left'].some(side=>parseFloat(style['border'+side+'Width'])&&!clear(style['border'+side+'Color']))};
  const blank=()=>{const body=document.body;return !body||(!body.querySelector('svg *,canvas,video,iframe,object,embed,input,select,textarea,button')&&![...document.images].some(img=>img.complete&&img.naturalWidth)&&!body.innerText.trim()&&![...body.querySelectorAll('*')].some(drawn))};
  const report=()=>{const value=failed&&blank();if(value!==shown){shown=value;parent.postMessage({type:'opengeni.preview.failed',failed:value},'*')}};
  const check=()=>{if(!failed||document.readyState!=='complete'||timer)return;timer=setTimeout(()=>{timer=0;report()},250)};
  const fail=event=>{if(event.type==='error'&&event.target!==window&&!(event.target instanceof HTMLScriptElement))return;failed=true;check()};
  addEventListener('error',fail,true);
  addEventListener('unhandledrejection',fail);
  addEventListener('load',()=>{new MutationObserver(check).observe(document.body,{childList:true,subtree:true,characterData:true,attributes:true});report()});
  setTimeout(()=>{if(document.readyState!=='complete'){failed=true;report()}},12000);
})();
</script>`;
