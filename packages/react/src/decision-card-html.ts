// A card's own HTML (docs/decision-cards.md): the page it is drawn in, and what
// its controls say. The same look and helpers as a visual in a chat
// (`inlineHtmlDocument`), so an agent writes both the same way. Nothing the page
// tells can answer the card: it says how high it is and what its named controls
// say, and the card's own button sends that. DOM-free, so the phone app builds
// the same page.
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
    "html>body{padding:3px;touch-action:manipulation;overflow:hidden;-webkit-tap-highlight-color:transparent;-webkit-font-smoothing:antialiased;overflow-wrap:break-word}" +
    "#og-card{display:grid;grid-template-columns:minmax(0,1fr);gap:14px;margin:0;min-width:0}#og-card>*{min-width:0}" +
    // A finger never hovers, so a link shows that it is one.
    "#og-card a:not([class]){text-decoration:underline;text-decoration-color:color-mix(in srgb,currentColor 45%,transparent);text-underline-offset:3px}" +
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
 * Runs before the agent's own scripts, in a page that is theirs: whatever it
 * tells, they can tell too. So it tells nothing that answers the card. What the
 * controls say goes along with the person's own yes; in the phone app it also
 * tells how high the page is, where a finger holds a control (so the card stays
 * where it is) and which line they write on.
 */
const SCRIPT = `
document.currentScript.remove();
const native=window.ReactNativeWebView,up=parent;
const tell=message=>native?native.postMessage(JSON.stringify(message)):up.postMessage(message,'*');
let root;
const HOLDS='input[type=range],textarea,select,canvas,[data-holds]';
const fields=()=>[...root.querySelectorAll('input[name],select[name],textarea[name]')].filter(f=>f.name&&!f.disabled&&!/^(password|file|submit|button|reset|image)$/.test(f.type));
// What the person changed: what is different right after their hand was here. An
// agent's own buttons set a control without an event, or draw a new one.
const edited=new Set(SAVED?Object.keys(SAVED):[]);
let hand=-Infinity,before=null,sent='';
const tidy=text=>(text||'').trim().replace(/\\s+/g,' ');
const BOX=/^(checkbox|radio)$/;
// A label's words as they stand on the page: a new line there is a comma here, and
// elements side by side don't run together. Next to text only the page's own spaces count.
const FIELD='input,select,textarea,output,script,style',SMALL=',small,.text-small,.text-muted';
const words=(node,skip)=>[...node.childNodes].map(n=>{
  if(n.nodeType===3)return n.data.replace(/\\s+/g,' ');
  if(!(n instanceof Element)||n.matches(skip))return ' ';
  const display=getComputedStyle(n).display,inline=/^(inline|contents)/.test(display);
  const edge=beside=>!inline?'\\n':beside instanceof Element&&!n.matches('sup,sub')?' ':'';
  return n.matches('br')?'\\n':display==='none'?'':edge(n.previousSibling)+words(n,skip)+edge(n.nextSibling);
}).join('');
const line=text=>tidy(text.split('\\n').map(tidy).filter(Boolean).reduce((all,next)=>all+(!all||/[:;,.!?(\\u2013-]$/.test(all)||next.startsWith('(')?' ':', ')+next,'').replace(/\\( *\\)/g,'').replace(/ ([,.;:!?)])/g,'$1').replace(/[\\s:,]+$/,''));
// An output that comes first in a label takes it from the control it tells about.
const labelOf=f=>{const around=f.closest('label');return f.labels?.[0]??(around?.control?.matches('output')?around:null)};
const called=(f,brief)=>{
  const label=labelOf(f),own=label?.querySelector('[data-name]'),given=tidy(f.getAttribute('aria-label'))||own&&line(words(own,FIELD));
  if(given||!label)return given||'';
  const whole=line(words(label,FIELD)),short=brief?line(words(label,FIELD+SMALL)):'';
  return short&&whole.startsWith(short)?short:whole;
};
// The small text after a name isn't said, unless it tells two of them apart.
let names=new Map();
const nameAll=all=>{
  const by=new Map();names=new Map();
  for(const f of all){const short=called(f,true);by.set(short,[...(by.get(short)||[]),f])}
  for(const [short,same] of by)for(const f of same)names.set(f,same.length<2?short:called(f,false));
};
const named=f=>names.get(f)??'';
const DATES={date:{dateStyle:'medium'},month:{year:'numeric',month:'long'},'datetime-local':{dateStyle:'medium',timeStyle:'short'}};
const shown=f=>{const own=f.dataset.says??f.getAttribute('aria-valuetext');if(own!=null)return tidy(own);if(!f.value)return '';const how=DATES[f.type],at=how&&new Date(f.valueAsNumber);return at&&!isNaN(at)?at.toLocaleString(undefined,{...how,timeZone:'UTC'}):tidy(f.value)};
// How far a slider is, for its track.
const fill=()=>{for(const f of root.querySelectorAll('input[type=range]')){const low=+(f.min||0),high=+(f.max||100);f.style.setProperty('--at',high>low?(f.valueAsNumber-low)/(high-low)*100+'%':'0%')}};
const groups=()=>{const by=new Map();for(const f of fields())by.set(f.name,[...(by.get(f.name)||[]),f]);return by};
const mixed=all=>all.length>1&&!(BOX.test(all[0].type)&&all.every(f=>f.type===all[0].type));
const read=()=>{
  fill();
  nameAll(fields());
  const controls=[];
  for(const [name,all] of groups()){
    const f=all[0],base={name,label:named(f),value:f.value,says:'',on:[],off:[]};
    if(mixed(all)){
      // Fields that share a name: all of what they say, as a form sends it.
      const go=all.filter(x=>!BOX.test(x.type)||x.checked);
      controls.push({...base,kind:'many',value:go.map(x=>x.value),says:go.filter(x=>x.value).map(x=>[named(x)||name,shown(x)||x.value].join(': ')).join(', ')});
    }else if(f.type==='checkbox'){
      const on=all.filter(x=>x.checked),call=x=>named(x)||(all.length>1?x.value:name);
      controls.push({...base,kind:'many',value:on.map(x=>x.value),on:on.map(call),off:all.filter(x=>!x.checked).map(call)});
    }else if(f.type==='radio'){
      const on=all.find(x=>x.checked);
      if(on)controls.push({...base,kind:'one',value:on.value,label:named(on)||on.value,says:tidy(on.dataset.says)});
    }else if(f.type==='select-multiple'){
      const of=on=>[...f.options].filter(o=>o.selected===on).map(o=>tidy(o.text));
      controls.push({...base,kind:'many',value:[...f.selectedOptions].map(o=>o.value),on:of(true),off:of(false)});
    }else if(f.type==='select-one')controls.push({...base,kind:'value',says:tidy(f.dataset.says??f.selectedOptions[0]?.text)});
    else if(f.type==='hidden')controls.push({...base,kind:'one',label:'',says:tidy(f.dataset.says)});
    else if(f.type==='textarea')controls.push({...base,kind:'text',says:tidy(f.dataset.says??(f.checkVisibility?.()===false?f.value:''))});
    else if(/^(text|search|email|url|tel)$/.test(f.type))controls.push({...base,kind:'text',says:shown(f)});
    else controls.push({...base,kind:'value',says:shown(f)});
  }
  const now=new Map(controls.map(c=>[c.name,JSON.stringify(c.value)]));
  if(before&&performance.now()-hand<1000)for(const [name,value] of now)if(before.get(name)!==value)edited.add(name);
  before=now;
  for(const c of controls)c.edited=edited.has(c.name);
  const wrong=fields().find(f=>!f.checkValidity());
  const message={type:'opengeni.card.controls',controls,problem:wrong?[named(wrong),wrong.validationMessage].filter(Boolean).join(': '):null};
  const said=JSON.stringify(message);if(said!==sent){sent=said;tell(message)}
};
let due=0;const soon=()=>{clearTimeout(due);due=setTimeout(read,0)};
for(const n of ['pointerdown','pointermove','pointerup','click','keydown','keyup','input','change'])addEventListener(n,e=>{
  if(!root||n==='pointermove'&&!e.buttons)return;
  if(e.isTrusted)hand=performance.now();
  if(n==='input')fill();
  if(n!=='pointermove')soon();
},true);
// Room for all of it, also where the browser can't size a field by its text.
const grow=()=>{for(const f of root.querySelectorAll('textarea')){f.style.height='auto';f.style.height=f.scrollHeight+2+'px'}};
addEventListener('input',e=>{if(e.target.matches?.('textarea'))grow()});
// A form sends nowhere: the card's own button does.
addEventListener('submit',e=>e.preventDefault(),true);
const restore=()=>{for(const [name,all] of groups()){
  const v=SAVED[name];if(v===undefined)continue;
  const list=Array.isArray(v),has=value=>list?v.includes(value):v===value;
  if(list&&mixed(all)){
    // In the order they were read. A field always has a value there, a choice only when
    // it is on, so the values left must be more than the fields left.
    let at=0,left=all.filter(f=>!BOX.test(f.type)).length;
    for(const f of all){
      if(!BOX.test(f.type)){left--;f.value=v[at++]??''}
      else if(f.checked=v[at]===f.value&&v.length-at>left)at++;
    }
  }else for(const f of all){
    if(BOX.test(f.type))f.checked=has(f.value);
    else if(f.type==='select-multiple')for(const o of f.options)o.selected=has(o.value);
    else f.value=list?v[0]??'':v;
  }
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
  // A script can change a control without anything to hear.
  setInterval(read,500);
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
// In the phone app the card follows a sideways finger by itself. Letting go of it
// doesn't press what was under the finger. The card is off after 10, and takes the
// page along: from then on the finger stands still here.
if(native){
  const sideways=e=>{for(let n=e;n&&n!==root;n=n.parentElement)if(n.scrollWidth>n.clientWidth+1&&/auto|scroll/.test(getComputedStyle(n).overflowX))return true;return false};
  let from=null;
  addEventListener('pointerdown',e=>{if(e.isPrimary)from=e.pointerType!=='mouse'&&!e.target.closest?.(HOLDS)&&!sideways(e.target)?{x:e.screenX,moved:false}:null});
  addEventListener('pointermove',e=>{if(from&&e.isPrimary&&Math.abs(e.screenX-from.x)>8)from.moved=true});
  addEventListener('click',e=>{if(from?.moved&&e.isTrusted&&e.detail){from=null;e.preventDefault();e.stopPropagation()}},true);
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
  /** How much larger than usual the person reads text. */
  textScale?: number | undefined;
}): string {
  const known = JSON.stringify([input.saved, input.textScale ?? 1]).replaceAll("<", "\\u003c");
  return inlineHtmlDocument(
    `${look(input)}<script>(()=>{const [SAVED,SCALE]=${known};${SCRIPT}})();</script>` +
      `<div id="og-card">${input.html}</div>`,
  );
}
