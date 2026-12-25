// Cards whose middle an agent drew in HTML (docs/decision-cards.md), one for
// each thing people use them for: picking several, setting an amount, reading a
// chart, changing a text and comparing two drawings. Made-up data only.
import type { DecisionCard } from "@opengeni/sdk";

type HtmlSample = Pick<DecisionCard, "id" | "title" | "sessionTitle" | "sessionAvatar" | "body"> &
  Partial<DecisionCard> & { html: string };

const CUSTOMERS: [name: string, about: string, on: boolean][] = [
  ["Alder & Moe", "Uses it every day", true],
  ["Bakken Bikes", "Asked for this in October", true],
  ["Dahl Dental", "Uses it every day", true],
  ["Elm Street Bakery", "Has an open complaint", false],
  ["Fjord Ferries", "Asked for this last week", true],
  ["Granite Gym", "Uses it weekly", true],
  ["Holm Hotels", "Left in November", false],
  ["Iversen Interiors", "Uses it weekly", true],
  ["Juniper Clinic", "Uses it every day", true],
  ["Kvist Coffee", "New since Monday", true],
];

const invite: HtmlSample = {
  id: "invite",
  sessionTitle: "Launch agent",
  sessionAvatar: { kind: "icon", icon: "rocket", hue: 255 },
  title: "Invite these customers to try the new calendar?",
  ifYouWait: "Nobody is invited, and the trial starts late.",
  body: "I suggest eight of ten: Alder & Moe, Bakken Bikes, Dahl Dental, Fjord Ferries, Granite Gym, Iversen Interiors, Juniper Clinic and Kvist Coffee. Elm Street Bakery has an open complaint, and Holm Hotels left in November.",
  html: `<style>
.customers{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,250px),1fr));column-gap:28px;clip-path:inset(0 0 1px);margin:0;padding:0;border:0;min-width:0}
.customers label{min-height:54px;padding:6px 0;border-bottom:1px solid var(--border)}
.customers small{display:block;color:var(--muted-foreground)}
</style>
<fieldset class="customers"><legend class="sr-only">Customers to invite</legend>
${CUSTOMERS.map(([name, about, on]) => {
  const said = name.replaceAll("&", "&amp;");
  return `<label class="form-check"><input class="form-check-input" type="checkbox" name="customers" value="${said}"${on ? " checked" : ""}><span class="form-check-label"><span data-name>${said}</span><small>${about}</small></span></label>`;
}).join("\n")}
</fieldset>`,
  yesLabel: "Invite",
  noLabel: "Not now",
};

const deposit: HtmlSample = {
  id: "deposit",
  sessionTitle: "Sales agent",
  sessionAvatar: { kind: "icon", icon: "receipt", hue: 150 },
  title: "How much should Berg Logistics pay up front?",
  ifYouWait: "The offer goes out without a deposit on Friday.",
  body: "I suggest 30%, which is 45,000 of 150,000. It covers what we buy before they pay the first invoice, 42,000.",
  html: `<style>
.deposit{display:grid;gap:14px}.deposit .now{display:flex;align-items:baseline;gap:10px}
.deposit output{font-size:34px;line-height:40px;font-weight:600;font-variant-numeric:tabular-nums}
.deposit .key{display:flex;justify-content:space-between;gap:12px}
</style>
<div class="deposit">
  <div class="now"><output for="share" id="amount">45,000</output><span class="text-muted">of 150,000</span></div>
  <label class="form-label" style="margin:0"><span class="sr-only" data-name>Deposit</span>
    <input class="form-range" id="share" name="deposit" type="range" min="0" max="50" step="5" value="30">
    <span class="key text-small text-muted"><span>Nothing</span><span>Half</span></span></label>
  <p id="covers">Covers what we buy first, 42,000.</p>
</div>
<script>
const share=document.getElementById('share'),amount=document.getElementById('amount'),covers=document.getElementById('covers');
const show=()=>{
  const sum=share.value*1500,words=sum.toLocaleString('en');
  amount.textContent=words;
  covers.textContent=sum>=42000?'Covers what we buy first, 42,000.':(42000-sum).toLocaleString('en')+' less than what we buy first, 42,000.';
  share.dataset.says=words+' ('+share.value+'%)';
  share.setAttribute('aria-valuetext',share.dataset.says);
};
share.addEventListener('input',show);show();
</script>`,
  yesLabel: "Use this",
  noLabel: "No deposit",
};

const COSTS: [month: string, now: number, then: number][] = [
  ["Jul", 210, 210],
  ["Aug", 260, 260],
  ["Sep", 330, 330],
  ["Oct", 410, 410],
  ["Nov", 500, 500],
  ["Dec", 610, 610],
  ["Jan", 740, 190],
  ["Feb", 890, 200],
  ["Mar", 1060, 215],
];

function bill(): string {
  const x = (index: number) => 14 + index * 39;
  const y = (cost: number) => 150 - (cost / 1100) * 130;
  const line = (from: number, to: number, pick: 1 | 2) =>
    COSTS.slice(from, to)
      .map((each, index) => `${index ? "L" : "M"}${x(from + index)} ${y(each[pick]).toFixed(1)}`)
      .join("");
  return `<svg class="bill" viewBox="0 0 360 176" role="img" aria-label="Dollars a month for logs: 610 in December. In March 1,060 as today, or 215 after the move.">
<path d="M0 150H360" stroke="var(--border)"/>
<path d="M${x(5)} ${y(610).toFixed(1)}V150" stroke="var(--border)" stroke-dasharray="3 4"/>
<path d="${line(5, 9, 1)}" fill="none" stroke="var(--muted-foreground)" stroke-width="2.5" stroke-linecap="round" stroke-dasharray="1 6"/>
<path d="${line(5, 9, 2)}" fill="none" stroke="var(--green)" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>
<path d="${line(0, 6, 1)}" fill="none" stroke="var(--foreground)" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>
<circle cx="${x(5)}" cy="${y(610).toFixed(1)}" r="4.5" fill="var(--foreground)"/>
<text class="say" x="${x(5) - 10}" y="${(y(610) - 6).toFixed(1)}" text-anchor="end">$610 now</text>
<text class="say" x="${x(8) - 24}" y="${(y(1060) + 1).toFixed(1)}" text-anchor="end">$1,060 as today</text>
<text class="say" x="${x(8) + 14}" y="${(y(215) - 12).toFixed(1)}" text-anchor="end">$215 after</text>
${COSTS.map(([month], index) => `<text x="${x(index)}" y="170" text-anchor="middle">${month}</text>`).join("")}
</svg>`;
}

const storage: HtmlSample = {
  id: "storage",
  sessionTitle: "Operations agent",
  sessionAvatar: { kind: "icon", icon: "database", hue: 30 },
  title: "Move logs older than 30 days to cheaper storage?",
  ifYouWait: "The bill grows by about 150 dollars a month.",
  body: "The bill was 610 dollars in December. Without the move it reaches about 1,060 in March; with it, about 215.",
  html: `<style>
.bill{display:block;width:100%;max-width:440px;margin:0 auto;height:auto}.bill text{font-size:12px;fill:var(--muted-foreground)}.bill .say{font-size:14px;font-weight:600;fill:var(--foreground)}
</style>
${bill()}`,
  suggestion: {
    pick: "Move them tonight.",
    downside: "Searching a log older than 30 days takes about a minute instead of a second.",
  },
  yesLabel: "Move them",
  noLabel: "Leave them",
};

const wording: HtmlSample = {
  id: "wording",
  sessionTitle: "Support agent",
  sessionAvatar: { kind: "icon", icon: "megaphone", hue: 330 },
  title: "Put this on the status page?",
  ifYouWait: "People keep writing to ask. 14 have since lunch.",
  body: "“Exports are slow today. They finish, but can take up to an hour instead of a few minutes. Nothing is lost. We expect them to be back to normal by 18:00.”",
  html: `<style>
.notice{display:grid;gap:14px}.notice textarea{resize:none;overflow:hidden;padding:12px 14px;font-size:16px;line-height:24px}
</style>
<div class="notice">
<textarea class="form-control" name="text" aria-label="Text" required maxlength="400">Exports are slow today. They finish, but can take up to an hour instead of a few minutes. Nothing is lost. We expect them to be back to normal by 18:00.</textarea>
<label class="form-check form-switch"><input class="form-check-input" type="checkbox" name="email" value="yes"><span class="form-check-label">Email the 14 who asked</span></label>
</div>`,
  yesLabel: "Publish",
  noLabel: "Don't publish",
};

const plan = (says: string, inside: string): string =>
  `<svg viewBox="0 0 320 200" role="img" aria-label="${says}">
<path d="M200 196H316V4H4V196H150" fill="none" stroke="var(--foreground)" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>
<path d="M150 196A50 50 0 0 1 200 146V196" fill="none" stroke="var(--input)" stroke-width="2"/>
<rect x="20" y="20" width="76" height="34" rx="6" fill="var(--muted)"/><text x="58" y="41" text-anchor="middle">Sofa</text>
${inside}</svg>`;

const people = (spots: [number, number][]): string =>
  spots
    .map(([x, y]) => `<circle cx="${x}" cy="${y}" r="8" fill="var(--muted-foreground)"/>`)
    .join("");

const desk: HtmlSample = {
  id: "desk",
  sessionTitle: "Office agent",
  sessionAvatar: { kind: "icon", icon: "briefcase", hue: 200 },
  title: "Where should the new front desk stand?",
  ifYouWait: "The electrician comes on Monday and needs to know.",
  body: "By the east wall, six people can wait inside. In the middle, the queue reaches the door after four. The east wall needs a new socket, about 2,500.",
  html: `<style>
.desk{display:grid;gap:14px}.desk svg{display:block;width:100%;max-width:420px;margin:0 auto;height:auto}.desk text{font-size:13px;fill:var(--foreground)}.desk .on{fill:var(--primary-foreground);font-weight:600}
.desk .pick{display:grid;grid-template-columns:1fr 1fr;gap:4px;padding:4px;border-radius:12px;background:var(--muted)}
.desk .pick label{position:relative;display:grid;place-items:center;text-align:center;min-height:40px;border-radius:9px}
.desk .pick input{position:absolute;inset:0;width:100%;height:100%;margin:0;opacity:0;cursor:pointer}
.desk .pick label:has(:checked){background:var(--background);font-weight:600;box-shadow:0 1px 3px rgb(0 0 0/.18)}
.desk .pick label:has(:focus-visible){outline:2px solid var(--ring);outline-offset:1px}
</style>
<div class="desk">
<div class="pick" role="radiogroup" aria-label="Place"><label><input type="radio" name="place" value="middle" data-says="In the middle">In the middle</label><label><input type="radio" name="place" value="east" data-says="By the east wall" checked>By the east wall</label></div>
<div data-place="middle" hidden>${plan(
    "The desk in the middle. Four people wait, and the last one stands in the door.",
    `<rect x="138" y="62" width="88" height="32" rx="6" fill="var(--primary)"/><text class="on" x="182" y="83" text-anchor="middle">Desk</text>${people(
      [
        [182, 112],
        [180, 134],
        [177, 156],
        [175, 178],
      ],
    )}`,
  )}</div>
<div data-place="east">${plan(
    "The desk by the east wall. Six people wait in the room, clear of the door.",
    `<rect x="270" y="38" width="32" height="100" rx="6" fill="var(--primary)"/><text class="on" x="286" y="92" text-anchor="middle" transform="rotate(-90 286 88)">Desk</text>${people(
      [
        [252, 88],
        [230, 88],
        [208, 88],
        [186, 88],
        [164, 88],
        [142, 88],
      ],
    )}`,
  )}</div>
<p id="about">Six can wait inside. Needs a new socket, about 2,500.</p>
</div>
<script>
const about={middle:'The queue reaches the door after four. The socket is there already.',east:'Six can wait inside. Needs a new socket, about 2,500.'};
const place=()=>document.querySelector('[name=place]:checked').value;
document.querySelector('.pick').addEventListener('input',()=>{
  for(const each of document.querySelectorAll('[data-place]'))each.hidden=each.dataset.place!==place();
  document.getElementById('about').textContent=about[place()];
});
</script>`,
  yesLabel: "Put it there",
  noLabel: "Not decided",
};

/** In the order a stack shows them. */
export const DECISION_CARD_HTML_SAMPLES: readonly HtmlSample[] = [
  invite,
  deposit,
  storage,
  wording,
  desk,
];
