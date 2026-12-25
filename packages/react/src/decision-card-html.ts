// A card's own HTML (docs/decision-cards.md): the page it is drawn in, and what
// its controls say. The same look and helpers as a visual in a chat
// (`inlineHtmlDocument`), so an agent writes both the same way. The page answers
// nothing: it tells the card what its named controls say, and the card's own
// button sends it. DOM-free, so the phone app builds the same page.
import { inlineHtmlDocument } from "./components/artifacts/inline-html-document";
import type { DecisionCardFieldValues } from "./decision-card-controls";

/** The app's colors for what is inside, as CSS values. */
export type DecisionCardHtmlColors = {
  /** Behind the HTML: the card itself. */
  card: string;
  fg: string;
  muted: string;
  /** A quiet surface on the card. */
  soft: string;
  border: string;
  borderStrong: string;
  accent: string;
  accentFg: string;
  danger: string;
};

/** Values from the app's theme never end the style they are put in. */
const css = (value: string): string => value.replaceAll(/[<>{};]/gu, "");

function look(input: {
  colors: DecisionCardHtmlColors;
  seal?: string;
  scheme: "light" | "dark";
  font?: { faces: string; family: string } | undefined;
  textScale?: number | undefined;
}): string {
  const { colors: c, font, scheme } = input;
  const color = (name: string, value: string) => `--${name}:${css(value)};`;
  return (
    `<style>${font ? font.faces.replaceAll("</", "<\\/") : ""}:root{color-scheme:${scheme};background:transparent!important;-webkit-text-size-adjust:${Math.round((input.textScale ?? 1) * 100)}%;` +
    color("background", c.card) +
    color("foreground", c.fg) +
    color("card", c.soft) +
    color("card-foreground", c.fg) +
    color("secondary", c.card) +
    color("secondary-foreground", c.fg) +
    color("muted-foreground", c.muted) +
    color("border", c.border) +
    color("input", c.borderStrong) +
    color("primary", c.accent) +
    color("primary-foreground", c.accentFg) +
    color("ring", c.accent) +
    color("destructive", c.danger) +
    `--font-size-base:15px;--font-weight-normal:400;${font ? `--font-sans:${css(font.family)};` : ""}}` +
    // Focus rings need a little room; the frame is that much wider than the card's text.
    // In a frame, this page hears a sideways finger and tells the card. In the phone
    // app the card hears it by itself, and iOS would keep it from the card with `pan-y`.
    `html>body{touch-action:${input.seal === undefined ? "manipulation" : "pan-y"}}` +
    "html>body{padding:3px;overflow:hidden;-webkit-tap-highlight-color:transparent;-webkit-font-smoothing:antialiased;overflow-wrap:break-word}" +
    "#og-card{display:grid;grid-template-columns:minmax(0,1fr);gap:14px;margin:0;min-width:0}#og-card>*{min-width:0}" +
    // The controls at the size of the card's own text, in line with it.
    ".form-check{gap:12px;padding-inline:0;cursor:pointer}.form-check-label{display:block;min-width:0;min-height:0}" +
    ".form-check:not(.form-switch) .form-check-input{width:20px;height:20px}.form-check:not(.form-switch) .form-check-input[type=checkbox]{border-radius:6px}" +
    ".form-check:not(.form-switch) .form-check-input[type=checkbox]:checked::before{mask-size:15px 15px}" +
    ".form-check-input[type=radio]:checked{background:radial-gradient(circle,var(--primary-foreground) 0 4px,transparent 4.5px),var(--primary)}" +
    ".form-range{--track:color-mix(in srgb,var(--foreground) 12%,transparent);background:linear-gradient(to right,var(--primary) var(--at,0%),var(--track) var(--at,0%)) center/100% 4px no-repeat}" +
    ".form-range::-webkit-slider-thumb{width:26px;height:26px;margin-top:1px;box-shadow:0 1px 4px rgb(0 0 0/.2)}" +
    "@media (pointer:coarse){.form-range::-webkit-slider-thumb{margin-top:9px}}</style>"
  );
}

/**
 * Runs before the agent's own scripts. What it tells: what the controls say,
 * where a finger moves (in a frame, so the card follows it) or where one holds
 * a control (in the phone app, which moves the card itself), and the stack's keys.
 * A finger or a key can answer the card, so those carry the seal, which only
 * this script knows: a script of the agent's can't answer for the person.
 */
const SCRIPT = `
document.currentScript.remove();
const native=window.ReactNativeWebView,up=parent;
const tell=message=>native?native.postMessage(JSON.stringify(message)):up.postMessage(message,'*');
let root;
const HOLDS='input[type=range],textarea,select,canvas,[data-holds]';
const fields=()=>[...root.querySelectorAll('input[name],select[name],textarea[name]')].filter(f=>f.name&&!f.disabled&&!/^(password|file|submit|button|reset|image)$/.test(f.type));
const edited=new Set(SAVED?Object.keys(SAVED):[]);
const tidy=text=>(text||'').trim().replace(/\\s+/g,' ');
const named=f=>tidy(f.getAttribute('aria-label')||f.labels?.[0]?.querySelector('[data-name]')?.textContent||(f.labels?.[0]?[...f.labels[0].childNodes].filter(n=>!(n instanceof Element)||!n.matches('input,select,textarea,output,.text-muted')).map(n=>n.textContent).join(' '):''));
const DATES={date:{dateStyle:'medium'},month:{year:'numeric',month:'long'},'datetime-local':{dateStyle:'medium',timeStyle:'short'}};
const shown=f=>{const own=f.dataset.says??f.getAttribute('aria-valuetext');if(own!=null)return tidy(own);if(!f.value)return '';const how=DATES[f.type],at=how&&new Date(f.valueAsNumber);return at&&!isNaN(at)?at.toLocaleString(undefined,{...how,timeZone:'UTC'}):tidy(f.value)};
// How far a slider is, for its track.
const fill=()=>{for(const f of root.querySelectorAll('input[type=range]')){const low=+(f.min||0),high=+(f.max||100);f.style.setProperty('--at',high>low?(f.valueAsNumber-low)/(high-low)*100+'%':'0%')}};
const read=()=>{
  fill();
  const groups=new Map();
  for(const f of fields())groups.set(f.name,[...(groups.get(f.name)||[]),f]);
  const controls=[];
  for(const [name,all] of groups){
    const f=all[0],base={name,label:named(f),value:f.value,says:'',on:[],off:[],edited:edited.has(name)};
    if(f.type==='checkbox'){
      const on=all.filter(x=>x.checked);
      controls.push({...base,kind:'many',value:on.map(x=>x.value),on:on.map(x=>named(x)||x.value),off:all.filter(x=>!x.checked).map(x=>named(x)||x.value)});
    }else if(f.type==='radio'){
      const on=all.find(x=>x.checked);
      if(on)controls.push({...base,kind:'one',value:on.value,label:named(on)||on.value,says:tidy(on.dataset.says)});
    }else if(f.type==='select-multiple'){
      const of=on=>[...f.options].filter(o=>o.selected===on).map(o=>tidy(o.text));
      controls.push({...base,kind:'many',value:[...f.selectedOptions].map(o=>o.value),on:of(true),off:of(false)});
    }else if(f.type==='select-one')controls.push({...base,kind:'value',says:tidy(f.dataset.says??f.selectedOptions[0]?.text)});
    else if(f.type==='hidden')controls.push({...base,kind:'one',label:'',says:tidy(f.dataset.says)});
    else if(f.type==='textarea')controls.push({...base,kind:'text'});
    else if(/^(text|search|email|url|tel)$/.test(f.type))controls.push({...base,kind:'text',says:shown(f)});
    else controls.push({...base,kind:'value',says:shown(f)});
  }
  const wrong=fields().find(f=>!f.checkValidity());
  tell({type:'opengeni.card.controls',controls,problem:wrong?[named(wrong),wrong.validationMessage].filter(Boolean).join(': '):null});
};
let due=0;const soon=()=>{clearTimeout(due);due=setTimeout(read,0)};
const touched=e=>{if(e.isTrusted&&e.target.name)edited.add(e.target.name);soon()};
addEventListener('input',e=>{fill();touched(e)});addEventListener('change',touched);
// Room for all of it, also where the browser can't size a field by its text.
const grow=()=>{for(const f of root.querySelectorAll('textarea')){f.style.height='auto';f.style.height=f.scrollHeight+2+'px'}};
addEventListener('input',e=>{if(e.target.matches?.('textarea'))grow()});
// A form sends nowhere: the card's own button does.
addEventListener('submit',e=>e.preventDefault(),true);
const restore=()=>{for(const f of fields()){
  const v=SAVED[f.name];if(v===undefined)continue;
  if(f.type==='checkbox')f.checked=v.includes(f.value);
  else if(f.type==='radio')f.checked=f.value===v;
  else if(f.type==='select-multiple')for(const o of f.options)o.selected=v.includes(o.value);
  else f.value=v;
}
  // The agent's own scripts draw from its controls: what the person had set is told to them.
  for(const f of fields())if(f.name in SAVED)f.dispatchEvent(new Event('input',{bubbles:true}));
};
let where='';
const places=()=>{
  if(!native)return;
  const held=[...root.querySelectorAll(HOLDS+',.table-responsive')].filter(e=>!e.matches('.table-responsive')||e.scrollWidth>e.clientWidth+1).map(e=>{const b=e.getBoundingClientRect();return [b.left,b.top+scrollY,b.right,b.bottom+scrollY].map(Math.round)});
  const now=JSON.stringify(held);if(now!==where){where=now;tell({type:'opengeni.card.holds',held})}
};
// In the phone app nothing around the page hears what it tells its own window.
// Large text is as large as the page has the width for.
const fit=()=>{
  if(!(SCALE>1))return;
  const size=document.documentElement.style;
  for(let s=SCALE;;s-=.1){size.webkitTextSizeAdjust=Math.max(s,1)*100+'%';if(s<=1||root.scrollWidth<=root.clientWidth)return}
};
let high=0;
const tall=()=>{if(!native)return;const now=Math.ceil(root.getBoundingClientRect().height);if(now!==high){high=now;tell({type:'opengeni.card.height',height:now})}};
if(native)addEventListener('message',e=>{if(e.data?.type==='opengeni.preview.failed')tell(e.data)});
let wide=innerWidth;addEventListener('resize',()=>{if(root&&innerWidth!==wide){wide=innerWidth;fit()}});
addEventListener('DOMContentLoaded',()=>{
  root=document.body;
  if(SAVED)restore();
  fit();grow();places();read();tall();
  new ResizeObserver(()=>{grow();places();tall()}).observe(root);
  new MutationObserver(()=>{soon();places()}).observe(root,{subtree:true,childList:true,attributes:true,attributeFilter:['value','data-says','aria-valuetext','disabled','hidden']});
});
// Which line the person writes on, for the phone's card to scroll to above the keyboard.
const caret=()=>{
  const f=document.activeElement;
  if(!f?.matches('textarea,input:not([type=checkbox],[type=radio],[type=range]),[contenteditable]'))return tell({type:'opengeni.card.caret',at:null});
  let {top,bottom}=f.getBoundingClientRect();
  if(f.matches('textarea')){
    // Written again as far as they are, a text ends on that line.
    const s=getComputedStyle(f),copy=document.createElement('div');
    for(const p of ['boxSizing','width','padding','border','font','letterSpacing'])copy.style[p]=s[p];
    copy.style.cssText+=';position:absolute;visibility:hidden;white-space:pre-wrap;overflow-wrap:break-word';
    copy.textContent=f.value.slice(0,f.selectionEnd)+'\\u200b';
    document.documentElement.append(copy);
    bottom=top+copy.offsetHeight-parseFloat(s.paddingBottom);top=bottom-(parseFloat(s.lineHeight)||20);
    copy.remove();
  }
  tell({type:'opengeni.card.caret',at:[top+scrollY,bottom+scrollY]});
};
if(native){for(const n of ['focusin','focusout','input'])addEventListener(n,()=>setTimeout(caret,0));document.addEventListener('selectionchange',caret)}
const sideways=e=>{for(let n=e;n&&n!==root;n=n.parentElement)if(n.scrollWidth>n.clientWidth+1&&/auto|scroll/.test(getComputedStyle(n).overflowX))return true;return false};
// Whether the card follows a finger that comes down here.
const free=e=>e.pointerType!=='mouse'&&!e.target.closest?.(HOLDS)&&!sideways(e.target);
// Letting go of the card doesn't press what was under the finger. The phone's card
// is off after 10, and takes the page along: from then on the finger stands still here.
let from=null;
addEventListener('pointerdown',e=>{if(e.isPrimary)from=free(e)?{x:e.screenX,moved:false}:null});
addEventListener('pointermove',e=>{if(from&&e.isPrimary&&Math.abs(e.screenX-from.x)>(native?8:10))from.moved=true});
addEventListener('click',e=>{if(from?.moved&&e.isTrusted&&e.detail){from=null;e.preventDefault();e.stopPropagation()}},true);
if(!native){
  let held=null;
  const drag=(phase,e)=>tell({type:'opengeni.card.drag',seal:SEAL,phase,x:e.screenX,y:e.screenY,at:e.timeStamp});
  addEventListener('pointerdown',e=>{
    if(!e.isTrusted)return;
    if(!e.isPrimary){if(held!==null)drag('cancel',e);held=null;return}
    if(!free(e))return;
    held=e.pointerId;drag('start',e);
  });
  const follow=(phase,over)=>e=>{if(!e.isTrusted||held!==e.pointerId)return;if(over)held=null;drag(phase,e)};
  addEventListener('pointermove',follow('move'));
  addEventListener('pointerup',follow('end',true));
  addEventListener('pointercancel',follow('cancel',true));
  // The stack's keys keep working, except where a control uses them itself.
  addEventListener('keydown',e=>{
    if(!e.isTrusted||e.defaultPrevented||e.metaKey||e.ctrlKey||e.altKey||e.isComposing)return;
    const own=e.target.closest?.('textarea,select,input:not([type=checkbox],[type=radio],[type=range]),[contenteditable]');
    if(own&&e.key!=='Escape')return;
    if(e.key.startsWith('Arrow')&&e.target.closest?.('input:not([type=checkbox]),[role=tab],[data-holds]'))return;
    if(/^(Arrow(Left|Right|Up|Down)|[a-z1-9]|Escape)$/i.test(e.key))tell({type:'opengeni.card.key',seal:SEAL,key:e.key});
  });
}
`;

/** The page a card's own HTML is drawn in, with what the person had set in it before. */
export function decisionCardHtmlDocument(input: {
  html: string;
  /** What the person had set, when this page replaces an earlier one. */
  saved: DecisionCardFieldValues | null;
  /**
   * Marks what a finger or a key did in a browser's frame, so the card can tell
   * it from a script. Not given in the phone app, where the page tells neither.
   */
  seal?: string;
  colors: DecisionCardHtmlColors;
  scheme: "light" | "dark";
  font?: { faces: string; family: string } | undefined;
  /** How much larger than usual the person reads text. */
  textScale?: number | undefined;
}): string {
  const known = JSON.stringify([input.saved, input.seal ?? null, input.textScale ?? 1]).replaceAll(
    "<",
    "\\u003c",
  );
  return inlineHtmlDocument(
    `${look(input)}<script>(()=>{const [SAVED,SEAL,SCALE]=${known};${SCRIPT}})();</script>` +
      `<div id="og-card">${input.html}</div>`,
  );
}
