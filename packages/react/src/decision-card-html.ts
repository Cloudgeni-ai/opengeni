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
  scheme: "light" | "dark";
  font?: { faces: string; family: string } | undefined;
}): string {
  const { colors: c, font, scheme } = input;
  const color = (name: string, value: string) => `--${name}:${css(value)};`;
  return (
    `<style>${font ? font.faces.replaceAll("</", "<\\/") : ""}:root{color-scheme:${scheme};background:transparent!important;-webkit-text-size-adjust:100%;` +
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
    "html>body{padding:3px;overflow:hidden;touch-action:pan-y;-webkit-tap-highlight-color:transparent;-webkit-font-smoothing:antialiased;overflow-wrap:break-word}" +
    "#og-card{display:grid;gap:14px;margin:0;min-width:0}#og-card>*{min-width:0}.form-range{touch-action:none}</style>"
  );
}

/**
 * Runs beside the agent's own scripts. What it tells: what the controls say,
 * where a finger moves (in a frame, so the card follows it) or where one holds
 * a control (in the phone app, which moves the card itself), and the stack's keys.
 */
const SCRIPT = `
const native=window.ReactNativeWebView;
const tell=message=>native?native.postMessage(JSON.stringify(message)):parent.postMessage(message,'*');
const root=document.getElementById('og-card');
const HOLDS='input[type=range],textarea,select,canvas,[data-holds]';
const fields=()=>[...root.querySelectorAll('input[name],select[name],textarea[name]')].filter(f=>f.name&&!f.disabled&&!/^(password|file|submit|button|reset|image)$/.test(f.type));
const edited=new Set(SAVED?Object.keys(SAVED):[]);
const tidy=text=>(text||'').trim().replace(/\\s+/g,' ');
const named=f=>tidy(f.getAttribute('aria-label')||f.labels?.[0]?.querySelector('[data-name]')?.textContent||(f.labels?.[0]?[...f.labels[0].childNodes].filter(n=>!(n instanceof Element)||!n.matches('input,select,textarea,output,.text-muted')).map(n=>n.textContent).join(' '):''));
const DATES={date:{dateStyle:'medium'},month:{year:'numeric',month:'long'},'datetime-local':{dateStyle:'medium',timeStyle:'short'}};
const shown=f=>{const own=f.dataset.says??f.getAttribute('aria-valuetext');if(own!=null)return tidy(own);if(!f.value)return '';const how=DATES[f.type],at=how&&new Date(f.valueAsNumber);return at&&!isNaN(at)?at.toLocaleString(undefined,{...how,timeZone:'UTC'}):tidy(f.value)};
const read=()=>{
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
addEventListener('input',touched);addEventListener('change',touched);
// Room for all of it, also where the browser can't size a field by its text.
const grow=()=>{for(const f of root.querySelectorAll('textarea')){f.style.height='auto';f.style.height=f.scrollHeight+2+'px'}};
addEventListener('input',e=>{if(e.target.matches?.('textarea'))grow()});
if(SAVED)for(const f of fields()){
  const v=SAVED[f.name];if(v===undefined)continue;
  if(f.type==='checkbox')f.checked=v.includes(f.value);
  else if(f.type==='radio')f.checked=f.value===v;
  else if(f.type==='select-multiple')for(const o of f.options)o.selected=v.includes(o.value);
  else f.value=v;
}
let where='';
const places=()=>{
  if(!native)return;
  const held=[...root.querySelectorAll(HOLDS+',.table-responsive')].filter(e=>!e.matches('.table-responsive')||e.scrollWidth>e.clientWidth+1).map(e=>{const b=e.getBoundingClientRect();return [b.left,b.top+scrollY,b.right,b.bottom+scrollY].map(Math.round)});
  const now=JSON.stringify(held);if(now!==where){where=now;tell({type:'opengeni.card.holds',held})}
};
new ResizeObserver(()=>{grow();places()}).observe(root);
new MutationObserver(()=>{soon();places()}).observe(root,{subtree:true,childList:true,attributes:true,attributeFilter:['value','data-says','aria-valuetext','disabled','hidden']});
const ready=()=>{
  // The agent's own scripts draw from its controls: what the person had set is told to them.
  if(SAVED)for(const f of fields())if(f.name in SAVED)f.dispatchEvent(new Event('input',{bubbles:true}));
  grow();places();read();
};
document.readyState==='loading'?addEventListener('DOMContentLoaded',ready):ready();
if(!native){
  let held=null,moved=false;
  const sideways=e=>{for(let n=e;n&&n!==root;n=n.parentElement)if(n.scrollWidth>n.clientWidth+1&&/auto|scroll/.test(getComputedStyle(n).overflowX))return true;return false};
  const drag=(phase,e)=>tell({type:'opengeni.card.drag',phase,x:e.screenX,y:e.screenY,at:e.timeStamp});
  addEventListener('pointerdown',e=>{
    moved=false;
    if(!e.isPrimary){if(held)drag('cancel',e);held=null;return}
    if(e.pointerType==='mouse'||e.target.closest?.(HOLDS)||sideways(e.target))return;
    held={id:e.pointerId,x:e.screenX};drag('start',e);
  });
  const follow=(phase,over)=>e=>{if(held?.id!==e.pointerId)return;if(Math.abs(e.screenX-held.x)>10)moved=true;if(over)held=null;drag(phase,e)};
  addEventListener('pointermove',follow('move'));
  addEventListener('pointerup',follow('end',true));
  addEventListener('pointercancel',follow('cancel',true));
  // Letting go of the card doesn't press what was under the finger.
  addEventListener('click',e=>{if(moved&&e.isTrusted){moved=false;e.preventDefault();e.stopPropagation()}},true);
  // The stack's keys keep working, except where a control uses them itself.
  addEventListener('keydown',e=>{
    if(e.defaultPrevented||e.metaKey||e.ctrlKey||e.altKey||e.isComposing)return;
    const own=e.target.closest?.('textarea,select,input:not([type=checkbox],[type=radio],[type=range]),[contenteditable]');
    if(own&&e.key!=='Escape')return;
    if(e.key.startsWith('Arrow')&&e.target.closest?.('input,[role=tab],[data-holds]'))return;
    if(/^(Arrow(Left|Right|Up|Down)|[a-z1-9]|Escape)$/i.test(e.key))tell({type:'opengeni.card.key',key:e.key});
  });
}
`;

/** The page a card's own HTML is drawn in, with what the person had set in it before. */
export function decisionCardHtmlDocument(input: {
  html: string;
  /** What the person had set, when this page replaces an earlier one. */
  saved: DecisionCardFieldValues | null;
  colors: DecisionCardHtmlColors;
  scheme: "light" | "dark";
  font?: { faces: string; family: string } | undefined;
}): string {
  const saved = JSON.stringify(input.saved).replaceAll("<", "\\u003c");
  return inlineHtmlDocument(
    `${look(input)}<form id="og-card" onsubmit="return false" autocomplete="off">${input.html}</form>` +
      `<script>(()=>{const SAVED=${saved};${SCRIPT}})();</script>`,
  );
}
