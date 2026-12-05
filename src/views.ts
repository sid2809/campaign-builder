// Server-rendered pages. Every value shown goes through esc().
import { MATCH_TYPES, MODELS } from './config.ts';
import type { ListItem, Lists } from './lists.ts';

export const esc = (value: unknown): string =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

export const APP_NAME = 'Ads Buddy AI';

// Colours as CSS variables: light by default, dark when the computer is dark or the switch says so.
const LIGHT = '--bg:#F5F5F9;--tile:#FFFFFF;--line:#E7E7EE;--text:#15151C;--muted:#5E6072;--accent:#5746D9;--accent-text:#FFFFFF;--accent-tint:#DAD5FB;--soft:#EEEBFD;--soft-text:#4333B8;--ok:#0B6E43;--ok-bg:#E3F4EB;--warn:#7A4F00;--warn-bg:#FBF0D5;--bad:#A8200F;--bad-bg:#FBE7E4;--track:#EFEFF6;--field:#F7F7FB;--shadow:0 18px 50px rgba(21,21,28,.16)';
const DARK = '--bg:#0C0C12;--tile:#16161F;--line:#2A2A39;--text:#EFEFF6;--muted:#A6A8BC;--accent:#7C6CF0;--accent-text:#FFFFFF;--accent-tint:#E4E0FF;--soft:#27234F;--soft-text:#CFC9FF;--ok:#5AD19A;--ok-bg:#12301F;--warn:#EBC15A;--warn-bg:#33290C;--bad:#FF8A7D;--bad-bg:#3A1714;--track:#24242F;--field:#101018;--shadow:0 18px 50px rgba(0,0,0,.5)';

const CSS = `
:root{${LIGHT};color-scheme:light}
@media (prefers-color-scheme:dark){:root:not([data-theme=light]){${DARK};color-scheme:dark}}
:root[data-theme=dark]{${DARK};color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:14px/1.45 Inter,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}
a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}
h1{font-size:28px;line-height:1.2;font-weight:700;letter-spacing:-.02em;margin:0;overflow-wrap:anywhere}h2{font-size:16px;font-weight:700;margin:0 0 12px}
.sub{color:var(--muted);margin:4px 0 0}
.muted{color:var(--muted)}.small{font-size:13px}.num{text-align:right;font-variant-numeric:tabular-nums}
header{position:sticky;top:0;z-index:30;max-width:1120px;margin:0 auto;padding:14px 28px 8px;background:var(--bg)}
.top{background:var(--tile);border:1px solid var(--line);border-radius:20px;padding:8px 10px 8px 18px;min-height:60px;display:flex;flex-wrap:wrap;align-items:center;gap:6px 22px;box-shadow:0 1px 2px rgba(21,21,28,.04)}
.top nav{display:flex;flex-wrap:wrap;gap:4px;flex:1}
.top nav a{color:var(--muted);font-weight:500;white-space:nowrap;padding:9px 16px;border-radius:999px}
.top nav a:hover{text-decoration:none;color:var(--text);background:var(--track)}
.top nav a.on{background:var(--accent);color:var(--accent-text);font-weight:600}
.iconbtn{width:44px;height:44px;padding:0;border-radius:14px;background:var(--track);color:var(--text);border:0;display:inline-flex;align-items:center;justify-content:center;cursor:pointer}
.iconbtn:hover{background:var(--soft);color:var(--soft-text)}
.pop .seg{margin:4px 8px 8px}.pop .seg button{flex:1;min-height:36px;justify-content:center;font-weight:600;font-size:13px;padding:0 10px;display:inline-flex;width:auto}
.pop .seg button[aria-pressed=true]{background:var(--tile);color:var(--text)}.pop .seg button:hover{background:var(--tile)}
.pop .cap{padding:8px 12px 2px;font-size:12px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--muted)}
.brand{display:inline-flex;align-items:center;gap:10px;color:var(--text);font-weight:700;font-size:16px;letter-spacing:-.01em}.brand:hover{text-decoration:none}
.brand .mark{width:28px;height:28px;border-radius:9px;background:var(--accent);color:#fff;display:inline-flex;align-items:center;justify-content:center}
.brand .ai{background:var(--soft);color:var(--soft-text);border-radius:7px;padding:1px 7px;font-size:12px;letter-spacing:.04em}
.accent .brand{color:#fff}.accent .brand .mark{background:#fff;color:#3B2DB0}.accent .brand .ai{background:rgba(255,255,255,.22);color:#fff}
.seg{display:flex;gap:2px;background:var(--track);border-radius:10px;padding:2px}
.seg button{background:transparent;color:var(--muted);border:0;border-radius:8px;padding:0 10px;min-height:28px;font-size:12px;font-weight:600}
.seg button[aria-pressed=true]{background:var(--tile);color:var(--text)}
main{max-width:1120px;margin:0 auto;padding:14px 28px 40px;display:flex;flex-direction:column;gap:18px}
.head{display:flex;flex-wrap:wrap;gap:14px 20px;justify-content:space-between;align-items:center;padding:6px 2px 2px}
.headmain{display:flex;gap:16px;align-items:center;min-width:0;flex:1 1 320px}
.pageicon{flex:none;width:56px;height:56px;border-radius:18px;background:var(--soft);color:var(--soft-text);display:inline-flex;align-items:center;justify-content:center;font-weight:700;font-size:22px}
.pageicon.ok{background:var(--ok-bg);color:var(--ok)}.pageicon.warn{background:var(--warn-bg);color:var(--warn)}.pageicon.bad{background:var(--bad-bg);color:var(--bad)}
.eyebrow{font-size:12px;font-weight:600;letter-spacing:.07em;text-transform:uppercase;color:var(--muted);margin-bottom:4px}.eyebrow a{color:var(--muted)}.eyebrow a:hover{color:var(--accent)}
.head .meta{font-size:14px;margin-top:6px;gap:6px 18px}
.row{display:flex;flex-wrap:wrap;gap:10px;align-items:center}.row.nowrap{flex-wrap:nowrap}.between{justify-content:space-between}.end{justify-content:flex-end}
.bento{display:grid;grid-template-columns:repeat(12,minmax(0,1fr));gap:18px}
.tile{grid-column:span 12;background:var(--tile);border:1px solid var(--line);border-radius:22px;padding:24px;min-width:0}
.tile.tight{padding:18px}.tile.dashed{background:transparent;border:2px dashed var(--line);display:flex;align-items:center;justify-content:center;min-height:150px}
.tile.accent{background:var(--accent);color:#fff;border-color:var(--accent)}.tile.accent .lbl{color:var(--accent-tint)}.tile.accent a:not(.btn){color:#fff;text-decoration:underline}
.s2{grid-column:span 2}.s3{grid-column:span 3}.s4{grid-column:span 4}.s5{grid-column:span 5}.s6{grid-column:span 6}.s7{grid-column:span 7}.s8{grid-column:span 8}.s9{grid-column:span 9}
.stack{display:flex;flex-direction:column;gap:14px;height:100%;justify-content:space-between}
.col{display:flex;flex-direction:column;gap:18px;min-width:0}
.lbl{color:var(--muted);font-size:13px}
.big{font-size:32px;font-weight:700;letter-spacing:-.02em;font-variant-numeric:tabular-nums;margin-top:6px;overflow-wrap:anywhere}
.big.ok{color:var(--ok)}.big.warn{color:var(--warn)}.big.bad{color:var(--bad)}
.title2{font-size:22px;font-weight:700;margin-top:2px;overflow-wrap:anywhere}
button,.btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;background:var(--accent);color:var(--accent-text);border:1px solid var(--accent);border-radius:12px;padding:0 18px;min-height:44px;font:inherit;font-weight:600;cursor:pointer;white-space:nowrap}
.btn:hover{text-decoration:none}
button.quiet,.btn.quiet{background:var(--tile);color:var(--text);border-color:var(--line)}
button.white,.btn.white{background:#fff;color:#3B2DB0;border-color:#fff}
button.danger,.btn.danger{background:var(--bad);color:var(--tile);border-color:var(--bad)}
button.mini,.btn.mini{background:transparent;color:var(--text);border-color:var(--line);border-radius:10px;padding:0 12px;min-height:32px;font-size:13px}
button:disabled{opacity:.5;cursor:not-allowed}
form.inline{display:inline}
.pill{display:inline-block;background:var(--soft);color:var(--soft-text);border-radius:999px;padding:3px 11px;font-size:12px;font-weight:600;white-space:nowrap}
.pill.n{background:var(--track);color:var(--text)}.pill.ok{background:var(--ok-bg);color:var(--ok)}.pill.warn{background:var(--warn-bg);color:var(--warn)}.pill.bad{background:var(--bad-bg);color:var(--bad)}
.pill.wrap{white-space:normal;border-radius:12px}
.chip{display:inline-block;background:var(--soft);color:var(--soft-text);border-radius:999px;padding:3px 11px;font-size:12px;font-weight:600}.chip.warn{background:var(--warn-bg);color:var(--warn)}
.chip .x{background:none;border:0;color:inherit;padding:0 0 0 2px;min-height:0;font-size:14px;line-height:1}
.dot{display:inline-flex;align-items:center;gap:7px}.dot::before{content:"";flex:none;width:7px;height:7px;border-radius:50%;background:var(--muted)}
.dot.ok::before{background:var(--ok)}.dot.warn::before{background:var(--warn)}.dot.bad::before{background:var(--bad)}.dot.acc::before{background:var(--accent)}
.tabs{display:flex;gap:6px;flex-wrap:wrap}.tabs a{padding:8px 14px;border-radius:999px;color:var(--muted);font-weight:500}.tabs a:hover{text-decoration:none;color:var(--text)}
.tabs a.on{background:var(--soft);color:var(--soft-text);font-weight:600}
.scroll{overflow-x:auto}.scroll table{min-width:720px}.scroll td:first-child{min-width:190px}
table{width:100%;border-collapse:collapse}
th{text-align:left;color:var(--muted);font-size:12px;font-weight:500;padding:10px 14px;white-space:nowrap}th.num{text-align:right}
td{padding:12px 14px;border-top:1px solid var(--line);vertical-align:middle}
.kv{display:flex;justify-content:space-between;gap:16px;padding:10px 0;border-top:1px solid var(--line)}.kv span:first-child{color:var(--muted)}.kv span:last-child{font-weight:500;text-align:right;overflow-wrap:anywhere}
.note{border-radius:14px;padding:12px 16px;background:var(--track);border:1px solid var(--line)}
.note.ok{background:var(--ok-bg);color:var(--ok);border-color:transparent}.note.warn{background:var(--warn-bg);color:var(--warn);border-color:transparent}.note.bad{background:var(--bad-bg);color:var(--bad);border-color:transparent}
.note ul{margin:6px 0 0;padding-left:20px}
label{display:block;font-weight:600;margin-bottom:6px}
.hint{color:var(--muted);font-size:12px;font-weight:400;margin:6px 0 0}
input[type=text],input[type=password],input[type=search],select,textarea{width:100%;min-height:44px;padding:0 12px;border:1px solid var(--line);border-radius:12px;background:var(--field);color:var(--text);font:inherit}
textarea{min-height:96px;padding:10px 12px;resize:vertical}
input[type=file]{width:100%;font:inherit;color:var(--muted)}
.fields{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}.wide{grid-column:1/-1}
.radio{display:flex;gap:10px;flex-wrap:wrap}.radio label{font-weight:400;display:flex;gap:8px;align-items:center;margin:0;border:1px solid var(--line);border-radius:12px;padding:0 14px;min-height:44px}
.radio label:has(input:checked){border-color:var(--accent);background:var(--soft)}
input[type=radio]{accent-color:var(--accent)}
.picker .chips{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:6px}.picker .chips:empty{display:none}
.search{display:flex;align-items:center;gap:8px;border:1px solid var(--line);border-radius:12px;padding:0 12px;min-height:40px;color:var(--muted);background:var(--field)}
.search input{border:0;background:transparent;min-height:0;padding:0;width:190px;outline:0}.search.wide input{width:290px}
.ring{flex:none}
.bar{height:10px;background:var(--track);border-radius:999px;overflow:hidden}.bar i{display:block;height:100%;background:var(--accent);border-radius:999px}
.steps{display:flex;flex-wrap:wrap;gap:6px 14px;font-size:13px;color:var(--muted)}.steps span{display:inline-flex;align-items:center;gap:6px}
.steps b{width:20px;height:20px;border-radius:50%;background:var(--track);color:var(--muted);display:inline-flex;align-items:center;justify-content:center;font-size:11px}
.steps .done{color:var(--text)}.steps .done b{background:var(--accent);color:#fff}.steps .now{color:var(--text);font-weight:600}.steps .now b{background:var(--soft);color:var(--soft-text);outline:2px solid var(--accent)}
.avatar{flex:none;width:44px;height:44px;border-radius:14px;background:var(--soft);color:var(--soft-text);display:inline-flex;align-items:center;justify-content:center;font-weight:700;font-size:16px}
.avatar.ok{background:var(--ok-bg);color:var(--ok)}.avatar.warn{background:var(--warn-bg);color:var(--warn)}.avatar.bad{background:var(--bad-bg);color:var(--bad)}
.runcell{display:flex;gap:14px;align-items:center;min-width:0}.runcell .name{font-weight:600;font-size:15px;color:var(--text)}
.meta{display:flex;flex-wrap:wrap;gap:4px 14px;color:var(--muted);font-size:13px;margin-top:4px}.meta span{display:inline-flex;align-items:center;gap:5px;white-space:nowrap}
details.menu{position:relative}details.menu>summary{list-style:none}details.menu>summary::-webkit-details-marker{display:none}
details.menu>.pop{position:absolute;right:0;top:calc(100% + 8px);z-index:20;width:330px;max-width:calc(100vw - 56px);background:var(--tile);border:1px solid var(--line);border-radius:20px;padding:8px;box-shadow:var(--shadow)}
.pop button,.pop a.item{display:flex;gap:12px;align-items:center;justify-content:flex-start;width:100%;text-align:left;background:transparent;border:0;border-radius:12px;padding:10px 12px;min-height:52px;color:var(--text);white-space:normal;font-weight:400}
.pop button:hover,.pop a.item:hover{background:var(--track);text-decoration:none}
.pop b{display:block;font-weight:600}.pop small{display:block;color:var(--muted);font-size:12px}
.pop .red{color:var(--bad)}.pop hr{border:0;border-top:1px solid var(--line);margin:6px 4px}
.pop .off{padding:10px 12px;color:var(--muted);font-size:12px}
details.fold{border-top:1px solid var(--line);padding:14px 0}details.fold:first-of-type{border-top:0;padding-top:0}details.fold>summary{cursor:pointer;font-weight:700;font-size:16px}
.adgroup{margin:16px 0 0}.kws{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}
.adgrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:14px;margin-top:14px}
.adcard{border:1px solid var(--line);border-radius:16px;padding:16px;background:var(--field);min-width:0;overflow-wrap:anywhere}
.adcard .heads{display:flex;flex-wrap:wrap;gap:6px;margin-top:12px}.adcard .heads span{background:var(--tile);border:1px solid var(--line);border-radius:8px;padding:3px 8px;font-size:12px}
.adcard details summary{cursor:pointer;color:var(--accent);font-size:12px;font-weight:600;margin-top:10px}
.themegrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:10px}
.themebox{display:flex;align-items:center;gap:6px;border:1px solid var(--line);border-radius:12px;padding:0 6px 0 4px;background:var(--field)}
.themebox input{border:0;background:transparent;min-height:42px;font-weight:500}.themebox button{background:transparent;border:0;color:var(--muted);padding:0;min-width:32px;min-height:32px;font-size:18px}
.dialog{max-width:580px;width:100%;margin:6vh auto 0;display:flex;flex-direction:column;gap:16px;box-shadow:var(--shadow)}
.choice{display:flex;gap:12px;align-items:flex-start;border:1px solid var(--line);border-radius:16px;padding:14px;font-weight:400;margin:0}
.choice:has(input:checked){border-color:var(--accent);background:var(--soft)}.choice b{display:block}.choice small{display:block;color:var(--muted);font-size:13px;margin-top:2px}
.iconbox{flex:none;width:40px;height:40px;border-radius:12px;background:var(--bad-bg);color:var(--bad);display:inline-flex;align-items:center;justify-content:center}
.iconbox.soft{background:var(--soft);color:var(--soft-text);width:44px;height:44px}
.login{min-height:100vh;display:flex;align-items:center;justify-content:center;padding:28px}
.login .bento{max-width:760px;width:100%}
.pager{display:flex;justify-content:space-between;flex-wrap:wrap;gap:8px;color:var(--muted);font-size:13px;padding:12px 14px 0;border-top:1px solid var(--line)}
@media (max-width:900px){
  .s2,.s3,.s4{grid-column:span 6}.s5,.s6,.s7,.s8,.s9{grid-column:span 12}
  header,main{padding-left:16px;padding-right:16px}h1{font-size:23px}.top{padding:8px 8px 8px 14px;gap:6px 12px}.top>details.menu{order:2;margin-left:auto}.top nav{order:3;flex-basis:100%;flex-wrap:nowrap;overflow-x:auto;padding-bottom:2px}.pageicon{width:46px;height:46px;border-radius:14px;font-size:18px}.top nav a{padding:8px 12px}
}
@media (max-width:560px){.s4{grid-column:span 12}.s2,.s3{grid-column:span 6}.big{font-size:26px}.search.wide input{width:200px}.fields{grid-template-columns:minmax(0,1fr)}.tile{padding:18px;border-radius:18px}.search input{width:130px}}
`;

// ---------- icons (inline, stroke) ----------
const svg = (paths: string, size = 16) =>
  `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;
const ICONS = {
  spark: '<path d="M5 19V11"/><path d="M12 19V5"/><path d="M19 19v-5"/>',
  play: '<polygon points="6 4 20 12 6 20 6 4"/>',
  pause: '<rect x="6" y="5" width="4" height="14"/><rect x="14" y="5" width="4" height="14"/>',
  stop: '<rect x="5" y="5" width="14" height="14" rx="2"/>',
  more: '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
  check: '<path d="M5 12l5 5 9-10"/>',
  plus: '<path d="M12 5v14"/><path d="M5 12h14"/>',
  up: '<path d="M12 20V8"/><path d="M7 13l5-5 5 5"/><path d="M5 4h14"/>',
  down: '<path d="M12 4v12"/><path d="M7 11l5 5 5-5"/><path d="M5 20h14"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/>',
  trash: '<path d="M4 7h16"/><path d="M9 7V4h6v3"/><path d="M6 7l1 13h10l1-13"/>',
  retry: '<path d="M3 12a9 9 0 1 0 3-6.7"/><path d="M3 4v5h5"/>',
  refresh: '<path d="M21 12a9 9 0 1 1-3-6.7"/><path d="M21 4v5h-5"/>',
  copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a1 1 0 0 1 1-1h10"/>',
  arrow: '<path d="M5 12h14"/><path d="M13 6l6 6-6 6"/>',
  lock: '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3a14 14 0 0 1 0 18a14 14 0 0 1 0-18"/>',
  cal: '<rect x="4" y="5" width="16" height="15" rx="2"/><path d="M4 10h16"/><path d="M9 3v4"/><path d="M15 3v4"/>',
  id: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M7 10h4"/><path d="M7 14h8"/>',
  sliders: '<path d="M4 7h10"/><path d="M18 7h2"/><circle cx="16" cy="7" r="2"/><path d="M4 17h2"/><path d="M10 17h10"/><circle cx="8" cy="17" r="2"/>',
  gauge: '<path d="M4 16a8 8 0 1 1 16 0"/><path d="M12 16l4-5"/><path d="M4 20h16"/>',
  runs: '<rect x="4" y="4" width="7" height="7" rx="2"/><rect x="13" y="4" width="7" height="7" rx="2"/><rect x="4" y="13" width="7" height="7" rx="2"/><rect x="13" y="13" width="7" height="7" rx="2"/>',
  out: '<path d="M10 5H6a1 1 0 0 0-1 1v12a1 1 0 0 0 1 1h4"/><path d="M15 8l4 4-4 4"/><path d="M19 12H10"/>',
};
export const icon = (name: keyof typeof ICONS, size = 16) => svg(ICONS[name], size);

export const brand = () => `<span class="brand"><span class="mark">${icon('spark')}</span><span>Ads Buddy</span><span class="ai">AI</span></span>`;

// Sets the saved theme before the page paints. Storage can be unavailable; then the computer's setting is used.
const THEME_HEAD = `<script>try{var t=localStorage.getItem('theme');if(t==='light'||t==='dark')document.documentElement.setAttribute('data-theme',t)}catch(e){}</script>`;
const THEME_SCRIPT = `<script>
(function () {
  var buttons = document.querySelectorAll('[data-set-theme]');
  function current() { try { var t = localStorage.getItem('theme'); return t === 'light' || t === 'dark' ? t : 'system'; } catch (e) { return document.documentElement.getAttribute('data-theme') || 'system'; } }
  function draw(now) { buttons.forEach(function (b) { b.setAttribute('aria-pressed', b.getAttribute('data-set-theme') === now ? 'true' : 'false'); }); }
  buttons.forEach(function (b) {
    b.addEventListener('click', function () {
      var t = b.getAttribute('data-set-theme');
      if (t === 'system') document.documentElement.removeAttribute('data-theme'); else document.documentElement.setAttribute('data-theme', t);
      try { if (t === 'system') localStorage.removeItem('theme'); else localStorage.setItem('theme', t); } catch (e) {}
      draw(t);
    });
  });
  draw(current());
  // A message in the address (?msg=...) is shown once: it is taken out of the address, so a reload or the
  // page's own update does not bring it back.
  try {
    var here = new URL(location.href);
    if (here.searchParams.has('msg')) { here.searchParams.delete('msg'); history.replaceState(null, '', here.pathname + (here.searchParams.toString() ? '?' + here.searchParams.toString() : '') + here.hash); }
  } catch (e) {}
  // A "More" menu closes when you click outside it.
  document.addEventListener('click', function (e) {
    document.querySelectorAll('details.menu[open]').forEach(function (d) { if (!d.contains(e.target)) d.removeAttribute('open'); });
  });
})();
</script>`;

export function page(title: string, active: string, body: string, signedIn = true): string {
  const link = (href: string, label: string, key: string) => `<a href="${href}" class="${active === key ? 'on' : ''}">${label}</a>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · ${APP_NAME}</title>${THEME_HEAD}
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap" media="print" onload="this.media='all'">
<style>${CSS}</style></head><body>
${
  signedIn
    ? `<header><div class="top"><a class="brand" href="/" aria-label="${APP_NAME}, home" style="padding:0">${brand()}</a><nav>${link('/', 'Runs', 'runs')}${link('/domains', 'Domains', 'domains')}${link('/bids', 'Bids', 'bids')}${link('/speed', 'Speed', 'speed')}${link('/runs/new', 'New run', 'new')}</nav>
<details class="menu"><summary class="iconbtn" aria-label="Appearance and sign out">${icon('sliders', 18)}</summary><div class="pop" style="width:270px">
<div class="cap">Appearance</div><div class="seg" role="group" aria-label="Theme"><button type="button" data-set-theme="light">Light</button><button type="button" data-set-theme="dark">Dark</button><button type="button" data-set-theme="system">System</button></div>
<hr><form method="post" action="/logout"><button>${icon('out', 18)}<span><b>Sign out</b></span></button></form></div></details></div></header>
<main>${body}</main>`
    : body
}
${THEME_SCRIPT}</body></html>`;
}

// ---------- small building blocks ----------
export const tile = (inner: string, cls = '') => `<section class="tile ${cls}">${inner}</section>`;
export const big = (value: number | string, label: string, tone = '') =>
  `<div class="lbl">${label}</div><div class="big ${tone}">${typeof value === 'number' ? value.toLocaleString('en-US') : esc(value)}</div>`;
export const pill = (text: string, tone: '' | 'n' | 'ok' | 'warn' | 'bad' = '') => `<span class="pill ${tone}">${esc(text)}</span>`;
export const dot = (text: string, tone: '' | 'ok' | 'warn' | 'bad' | 'acc' = '') => `<span class="dot ${tone}">${esc(text)}</span>`;
export const kv = (label: string, value: string) => `<div class="kv"><span>${label}</span><span>${esc(value)}</span></div>`;
// The top of a page: an icon tile, a small line above the title (where you are), the title, and a line under it.
// `sub` and `eyebrow` are HTML; `mark` is an icon name, or text (a letter) with an optional tone.
export function head(title: string, sub: string, right = '', extra: { eyebrow?: string; icon?: keyof typeof ICONS; letter?: string; tone?: string } = {}): string {
  const mark = extra.letter ? `<span class="pageicon ${extra.tone ?? ''}" aria-hidden="true">${esc(extra.letter)}</span>` : extra.icon ? `<span class="pageicon" aria-hidden="true">${icon(extra.icon, 24)}</span>` : '';
  return `<div class="head"><div class="headmain">${mark}<div style="min-width:0">${extra.eyebrow ? `<div class="eyebrow">${extra.eyebrow}</div>` : ''}<h1>${esc(title)}</h1>${sub ? `<div class="sub">${sub}</div>` : ''}</div></div><div class="row">${right}</div></div>`;
}
// A domain as people read it: no "https://", no "www.", no trailing slash.
export const showDomain = (name: string) => name.replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/\/+$/, '');
// A Google Ads account ID as Google shows it: 197-844-9758.
export const showAccount = (account: string) => {
  const digits = account.replace(/\D/g, '');
  return digits.length === 10 ? `${digits.slice(0, 3)}-${digits.slice(3, 6)}-${digits.slice(6)}` : account;
};
export const metaLine = (items: [keyof typeof ICONS, string][]) => `<div class="meta">${items.filter(([, text]) => text).map(([name, text]) => `<span>${icon(name, 14)}${text}</span>`).join('')}</div>`;
export function ring(percent: number, size = 132): string {
  const p = Math.max(0, Math.min(100, Math.round(percent)));
  return `<svg class="ring" role="img" aria-label="${p} percent" width="${size}" height="${size}" viewBox="0 0 120 120"><circle cx="60" cy="60" r="50" fill="none" stroke="var(--track)" stroke-width="12"/><circle cx="60" cy="60" r="50" fill="none" stroke="var(--accent)" stroke-width="12" stroke-linecap="round" stroke-dasharray="${Math.round(3.14 * p)} 314" transform="rotate(-90 60 60)"/><text x="60" y="67" text-anchor="middle" font-size="24" font-weight="700" fill="currentColor">${p}%</text></svg>`;
}
export const searchBox = (name: string, value: string, placeholder: string, wide = false) =>
  `<label class="search${wide ? ' wide' : ''}">${icon('search', 15)}<input type="search" name="${name}" value="${esc(value)}" placeholder="${esc(placeholder)}" aria-label="${esc(placeholder)}"></label>`;

export function problemsBox(problems: string[]): string {
  if (problems.length === 0) return '';
  return `<div class="note bad"><b>Not saved. Please fix:</b><ul>${problems.map((p) => `<li>${esc(p)}</li>`).join('')}</ul></div>`;
}

// The settings fields shared by a domain's defaults and a new run.
// A pick-by-name field over one of Google's lists. The form still posts the codes (in the hidden input).
function picker(name: string, label: string, items: ListItem[], value: string, hint: string, whenEmpty = '', cls = ''): string {
  return `<div class="${cls}"><label for="${name}-search">${label}</label><div class="picker" data-picker data-empty="${esc(whenEmpty)}">
<div class="chips"></div>
<input type="text" id="${name}-search" list="${name}-list" placeholder="Type a name…" autocomplete="off">
<datalist id="${name}-list">${items.map((i) => `<option value="${esc(i.name)}" data-code="${esc(i.code)}"></option>`).join('')}</datalist>
<input type="hidden" name="${name}" value="${esc(value)}"></div><p class="hint">${hint}</p></div>`;
}

const PICKER_SCRIPT = `<script>
document.querySelectorAll('[data-picker]').forEach(function (box) {
  var hidden = box.querySelector('input[type=hidden]'), search = box.querySelector('input[type=text]'), chips = box.querySelector('.chips');
  var options = Array.prototype.slice.call(box.querySelectorAll('option'));
  var nameOf = {}, codeOf = {};
  options.forEach(function (o) { nameOf[o.dataset.code] = o.value; codeOf[o.value.toLowerCase()] = o.dataset.code; });
  function codes() { return hidden.value.split(',').map(function (c) { return c.trim(); }).filter(Boolean); }
  function set(list) { hidden.value = list.join(', '); draw(); hidden.dispatchEvent(new Event('input', { bubbles: true })); }
  function draw() {
    chips.textContent = '';
    if (codes().length === 0 && box.dataset.empty) { var none = document.createElement('span'); none.className = 'chip warn'; none.textContent = box.dataset.empty; chips.appendChild(none); }
    codes().forEach(function (code) {
      var chip = document.createElement('span'); chip.className = 'chip'; chip.textContent = (nameOf[code] || code) + ' ';
      var x = document.createElement('button'); x.type = 'button'; x.className = 'x'; x.textContent = '×'; x.setAttribute('aria-label', 'Remove ' + (nameOf[code] || code));
      x.addEventListener('click', function () { set(codes().filter(function (c) { return c !== code; })); });
      chip.appendChild(x); chips.appendChild(chip);
    });
  }
  function add() {
    var code = codeOf[search.value.trim().toLowerCase()];
    if (!code) return;
    if (codes().indexOf(code) < 0) set(codes().concat([code]));
    search.value = '';
  }
  search.addEventListener('input', add); search.addEventListener('change', add);
  search.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); add(); } });
  draw();
});
</script>`;

// The settings form, in groups (one tile each). Shared by a domain's defaults and a new run.
export function settingsFields(v: Record<string, string>, forRun: boolean, lists?: Lists): string {
  const text = (name: string, label: string, hint: string, cls = '') =>
    `<div class="${cls}"><label for="${name}">${label}</label><input type="text" id="${name}" name="${name}" value="${esc(v[name] ?? '')}"><p class="hint">${hint}</p></div>`;
  const select = (name: string, label: string, options: [string, string][], hint: string, cls = '') =>
    `<div class="${cls}"><label for="${name}">${label}</label><select id="${name}" name="${name}">${options
      .map(([value, text]) => `<option value="${esc(value)}"${v[name] === value ? ' selected' : ''}>${esc(text)}</option>`)
      .join('')}</select><p class="hint">${hint}</p></div>`;
  const review = forRun
    ? `<div class="wide"><label>Review before publishing?</label><div class="radio">
<label><input type="radio" name="review" value="yes"${v.review === 'yes' ? ' checked' : ''} required> Yes: stop for theme confirmation and Approve</label>
<label><input type="radio" name="review" value="no"${v.review === 'no' ? ' checked' : ''} required> No: go straight to upload</label></div>
<p class="hint">Asked on every run. Campaigns are always created paused.</p></div>`
    : `<input type="hidden" name="review" value="yes">`;
  const group = (title: string, span: string, inner: string) => tile(`<h2>${title}</h2><div class="fields">${inner}</div>`, span);
  return `${group(
    'Account and naming',
    's7',
    `${text('account', 'Ad account', 'Google Ads account ID under the MCC, e.g. 197-844-9758. One account per run.')}
${text('labels', 'Labels', 'One or several, separated by commas. Missing labels are created in the account.')}
${text('namePattern', 'Campaign name pattern', '{theme} and {number} are filled in, e.g. "{theme} | {number}" gives "Chicken | 0001".')}
${select('numbering', 'Campaign numbering', [['restart', 'Restart at 0001'], ['continue', "Continue after the domain's last number"]], 'Google does not allow two campaigns with the same name in one account.')}`,
  )}${group(
    'Bidding and budget',
    's5',
    `${text('maxCpc', 'Max CPC cap (₹)', 'Maximize Clicks, with the CPC capped at this.', 'wide')}
${text('budget', 'Daily budget per campaign (₹)', 'Each campaign gets its own budget.', 'wide')}`,
  )}${group(
    'Targeting',
    's6',
    `${
      lists
        ? picker('countries', 'Countries', lists.countries, v.countries ?? '', "From Google's list. One or several: people in these countries (presence). None selected = worldwide.", 'Worldwide (no country selected)', 'wide')
        : text('countries', 'Countries', "2-letter codes, separated by commas (US, GB, CA). Google's list of names is not loaded yet. People in these countries (presence). Empty = worldwide.", 'wide')
    }
${
      lists
        ? picker('languages', 'Languages', lists.languages, v.languages ?? '', "From Google's list. One or several.")
        : text('languages', 'Languages', "Language codes, separated by commas (en, es). Google's list of names is not loaded yet.")
    }
${select('matchType', 'Keyword match type', MATCH_TYPES.map((m) => [m, m[0] + m.slice(1).toLowerCase()] as [string, string]), 'Applies to every keyword of the run.')}
${select('keywordOrder', 'Keywords', [['all', 'All keywords with the campaign'], ['main_first', 'Main keyword first, the rest in reserve']], 'Main keyword first: a campaign is created with one keyword per article (the first in its Keyword cell). The other keywords are kept and added on their own once no run has a campaign left to upload. Every keyword costs one of Google\'s daily operations, so campaigns get created faster this way.', 'wide')}`,
  )}${group(
    'Structure',
    's6',
    `${text('adsPerAdGroup', 'Ads per ad group', '1 to 3. Google allows at most 3 enabled responsive search ads in an ad group.')}
${text('adGroupsPerCampaign', 'Ad groups per campaign', 'A campaign never mixes themes.')}
${text('pilot', 'Pilot campaigns', 'How many campaigns go first as a pilot. 0 = no pilot.', 'wide')}`,
  )}${group(
    'Ad copy',
    '',
    `${select('model', 'Model', MODELS.map((m) => [m, m] as [string, string]), 'Used for themes, tagging and ad copy.')}
${review}
<div class="wide"><label for="copyRules">Copy instructions</label><textarea id="copyRules" name="copyRules" placeholder="Leave empty to use the default rules (no clickbait wording; &quot;Best&quot; and &quot;2026&quot; where natural).">${esc(v.copyRules ?? '')}</textarea>
<p class="hint">One instruction per line. Always 15 headlines (30 characters) and 4 descriptions (90 characters). Tracking suffix: the same as Faith and Kitchen. Networks: Google Search only.</p></div>`,
  )}${lists ? PICKER_SCRIPT : ''}`;
}

export function chip(text: string, kind: '' | 'ok' | 'warn' | 'bad' = ''): string {
  return `<span class="pill ${kind || 'n'}">${esc(text)}</span>`;
}

// The tone of a run's status: waiting for the user is amber, stopped or an error red, working violet, done green.
export function statusTone(status: string, waiting: string | null): 'warn' | 'bad' | 'ok' | 'acc' | '' {
  if (waiting) return 'warn';
  if (/^(Stopped|Error|Nothing was uploaded)/.test(status)) return 'bad';
  if (/^Uploaded and enabled/.test(status)) return 'ok';
  if (/^(Uploaded|Pilot uploaded|Waiting: )/.test(status)) return '';
  return 'acc';
}

export function statusChip(status: string, waiting: string | null): string {
  const tone = statusTone(status, waiting);
  return `<span class="pill wrap ${tone === 'acc' ? '' : tone || 'n'}">${esc(status.length > 90 ? `${status.slice(0, 90)}…` : status)}</span>`;
}

export const fmtDate = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : '');
// "1 campaign", "2 campaigns".
export const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
export const fmtDay = (d: Date | string | null | undefined) => (d ? new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }) : '');
