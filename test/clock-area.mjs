// iPhone clock area guard. Rog 2026-12-29: no update may ever bring the blur or a light band back behind the clock.
// iOS tints the area under the clock from the page background and blurs content that scrolls under it, so:
//  - html and body must stay dark #232326 (only the app area inside is light),
//  - no rule may give the page a light or gradient background,
//  - a solid dark .notch strip must sit under the clock, 12px taller than the safe area on phones and in the installed app.
// Rules inside @media print, and class-qualified variants like html.light (public client report), are not the app shell.
import { readFileSync } from "node:fs";

const src = readFileSync(new URL("../src/page.html", import.meta.url), "utf8");
const css = [...src.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map(m => m[1]).join("\n").replace(/\/\*[\s\S]*?\*\//g, "");
let fails = 0;
const ok = (c, name) => { console.log((c ? "ok   " : "FAIL ") + name); if (!c) fails++; };

// Flatten CSS into rules with their @media context.
function parse(text, media = "") {
  const out = []; let i = 0;
  while (i < text.length) {
    const open = text.indexOf("{", i); if (open < 0) break;
    const head = text.slice(i, open).trim();
    let depth = 1, j = open + 1;
    while (j < text.length && depth) { if (text[j] === "{") depth++; else if (text[j] === "}") depth--; j++; }
    const body = text.slice(open + 1, j - 1);
    if (head.startsWith("@media") || head.startsWith("@supports")) out.push(...parse(body, (media + " " + head).trim()));
    else if (!head.startsWith("@")) out.push({ media, sel: head.split(",").map(s => s.trim()), body });
    i = j;
  }
  return out;
}
const rules = parse(css).filter(r => !/print/.test(r.media));
const charVar = (css.match(/--char\s*:\s*([^;}\s]+)/) || [])[1] || "";
const DARK = new RegExp(`#232326|${charVar.toLowerCase() === "#232326" ? "var\\(--char\\)" : "^$"}`, "i");

function decls(body) {
  return body.split(";").map(d => d.trim()).filter(Boolean).map(d => {
    const k = d.indexOf(":"); return { prop: d.slice(0, k).trim(), val: d.slice(k + 1).trim() };
  }).filter(d => /^background(-color|-image)?$/.test(d.prop));
}
function winner(el) {
  let best = null;
  rules.forEach((r, n) => {
    if (!r.sel.includes(el)) return;
    for (const d of decls(r.body)) {
      const imp = /!important/.test(d.val);
      if (!best || imp || !best.imp) best = { ...d, imp, n, media: r.media };
    }
  });
  return best;
}

ok(/viewport-fit=cover/.test(src), "clock area: viewport-fit=cover");
ok(/apple-mobile-web-app-status-bar-style" content="black-translucent"/.test(src), "clock area: black-translucent status bar");
for (const el of ["html", "body"]) {
  const w = winner(el);
  ok(w && DARK.test(w.val), `clock area: ${el} background stays dark #232326 (now: ${w ? w.val : "not set"})`);
}
const pageBg = rules.filter(r => r.sel.some(s => /^(html|body)$/.test(s)));
ok(pageBg.every(r => decls(r.body).every(d => !/gradient/i.test(d.val))), "clock area: no gradient on html or body");
const notch = rules.find(r => r.sel.includes(".notch") && /position\s*:\s*fixed/.test(r.body) && decls(r.body).some(d => DARK.test(d.val)));
ok(!!notch, "clock area: solid dark fixed .notch strip under the clock");
ok(/class="notch"/.test(src), "clock area: the .notch element is on the page");
ok(rules.some(r => r.sel.includes(".notch") && /pointer:\s*coarse|display-mode:\s*standalone/.test(r.media) && /height\s*:\s*calc\(env\(safe-area-inset-top(,\s*0px)?\)\s*\+\s*12px\)/.test(r.body)),
  "clock area: strip is 12px taller than the safe area on phones (Safari reports 0)");

console.log(fails ? `\n${fails} clock-area check(s) FAILED` : "\nclock area: ALL PASSED");
process.exit(fails ? 1 : 0);
