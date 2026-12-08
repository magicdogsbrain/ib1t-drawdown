// Builds stress.html: one chart per scenario of IB1T's simulated monthly close
// against the sell ladder, plus the results. Standalone file, no outside links.
// Pure: returns a string.

const esc = s => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const gbp = x => "£" + x.toFixed(2);

function mdTable(md) {
  const rows = md.trim().split("\n").filter(l => !/^\|[-:| ]+\|$/.test(l)).map(l => l.replace(/^\||\|$/g, "").split("|").map(c => c.trim()));
  const [h, ...b] = rows;
  return `<table><thead><tr>${h.map(c => `<th>${esc(c)}</th>`).join("")}</tr></thead><tbody>${b.map(r => `<tr>${r.map(c => `<td>${esc(c.replace(/\*\*/g, ""))}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
}

// bands: [{ k, q05, q25, q50, q75, q95 }] for months 1..n; ladder: [{ k, price }]
function chart(id, bands, ladder, samples, entry) {
  const W = 520, H = 280, m = { l: 52, r: 64, t: 12, b: 34 };
  const n = bands.length;
  const vals = [entry, ...bands.flatMap(b => [b.q05, b.q95]), ...ladder.map(l => l.price), ...samples.flat()].filter(v => v > 0);
  let lo = Math.min(...vals) * 0.9, hi = Math.max(...vals) * 1.1;
  const y = v => m.t + (H - m.t - m.b) * (1 - (Math.log(v) - Math.log(lo)) / (Math.log(hi) - Math.log(lo)));
  const x = k => m.l + (W - m.l - m.r) * (k / n);
  const pts = (arr, f) => arr.map(b => `${x(b.k).toFixed(1)},${y(f(b)).toFixed(1)}`).join(" ");
  const area = (a, b) => `M${pts(bands, a).split(" ").join(" L")} L${pts([...bands].reverse(), b).split(" ").join(" L")} Z`;
  const ticks = [0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4, 5, 6, 8, 10, 12, 15, 20, 25, 30, 40, 50, 75, 100].filter(v => v >= lo && v <= hi);
  const xt = [0, 8, 16, 24, 32, 40].filter(k => k <= n);
  const first = { k: 0, q05: entry, q25: entry, q50: entry, q75: entry, q95: entry };
  const B = [first, ...bands];
  const p2 = (arr, f) => arr.map(b => `${x(b.k).toFixed(1)},${y(f(b)).toFixed(1)}`).join(" L");
  const band = (a, b) => `M${p2(B, a)} L${p2([...B].reverse(), b)} Z`;
  const last = bands.at(-1), lastL = ladder.at(-1);
  return `<svg viewBox="0 0 ${W} ${H}" class="chart" data-id="${id}" role="img" aria-label="Simulated IB1T price against the sell ladder">
  ${ticks.map(v => `<line class="grid" x1="${m.l}" x2="${W - m.r}" y1="${y(v)}" y2="${y(v)}"/><text class="ax" x="${m.l - 6}" y="${y(v) + 4}" text-anchor="end">£${v}</text>`).join("")}
  ${xt.map(k => `<text class="ax" x="${x(k)}" y="${H - m.b + 16}" text-anchor="middle">${k}</text>`).join("")}
  <text class="ax" x="${(m.l + W - m.r) / 2}" y="${H - 4}" text-anchor="middle">Months after buying</text>
  <line class="end" x1="${x(lastL.k)}" x2="${x(lastL.k)}" y1="${m.t}" y2="${H - m.b}"/><text class="ax" x="${x(lastL.k) + 4}" y="${m.t + 10}">ladder ends</text>
  <path class="b90" d="${band(b => b.q05, b => b.q95)}"/>
  <path class="b50" d="${band(b => b.q25, b => b.q75)}"/>
  ${samples.map(s => `<polyline class="sample" points="${[entry, ...s].map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" ")}"/>`).join("")}
  <polyline class="med" points="${x(0)},${y(entry)} ${pts(bands, b => b.q50)}"/>
  <polyline class="lad" points="${pts(ladder, l => l.price)}"/>
  <text class="lbl" x="${x(lastL.k) + 4}" y="${y(lastL.price) + 4}">Ladder</text>
  <text class="lbl" x="${x(last.k) + 4}" y="${y(last.q50) + 4}">Median</text>
  <line class="cross" x1="0" x2="0" y1="${m.t}" y2="${H - m.b}" visibility="hidden"/>
  <rect class="hit" x="${m.l}" y="${m.t}" width="${W - m.l - m.r}" height="${H - m.t - m.b}" data-l="${m.l}" data-w="${W - m.l - m.r}" data-n="${n}"/>
</svg>`;
}

export function htmlReport({ title, intro, resultsMd, inputsMd, scenarioLines, charts, actualLine }) {
  const data = {};
  const sections = charts.map((c, i) => {
    data["c" + i] = { bands: c.bands.map(b => [b.q05, b.q25, b.q50, b.q75, b.q95].map(v => +v.toFixed(4))), ladder: Object.fromEntries(c.ladder.map(l => [l.k, l.price])) };
    return `<section class="card"><h2>${esc(c.name)}</h2><p class="sub">${esc(c.sub)}</p>
<div class="legend"><span><i class="sw b90"></i>90% of paths</span><span><i class="sw b50"></i>middle half</span><span><i class="sw med"></i>median</span><span><i class="sw sample"></i>3 example paths</span><span><i class="sw lad"></i>sell ladder (rung price each month)</span></div>
${chart("c" + i, c.bands, c.ladder, c.samples, c.entry)}<div class="tip" id="tip-c${i}" hidden></div></section>`;
  }).join("\n");
  return `<!DOCTYPE html><html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>
:root{--bg:#f7f8f8;--card:#fff;--ink:#1b2426;--muted:#5d6b6e;--line:#dfe4e5;--s1:#257de0;--s2:#f47230}
@media (prefers-color-scheme:dark){:root{--bg:#121718;--card:#1b2224;--ink:#e6ecec;--muted:#9aa8aa;--line:#2f3a3c;--s1:#5a9ff0;--s2:#f68c55}}
body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:1120px;margin:0 auto;padding:24px}
h1{font-size:24px;margin:0 0 4px}h2{font-size:17px;margin:0}.sub{color:var(--muted);margin:2px 0 8px;font-size:13px}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:16px;margin:0 0 16px;position:relative}
.grid2{display:grid;grid-template-columns:repeat(auto-fit,minmax(480px,1fr));gap:16px}
table{border-collapse:collapse;width:100%;font-size:13px}th,td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--line);vertical-align:top}th{color:var(--muted);font-weight:600}
td:nth-child(n+2){font-variant-numeric:tabular-nums}
.chart{width:100%;height:auto;display:block}.grid{stroke:var(--line);stroke-width:1}.ax{fill:var(--muted);font-size:11px}
.b90{fill:var(--s1);opacity:.14}.b50{fill:var(--s1);opacity:.28}.med{fill:none;stroke:var(--s1);stroke-width:2}
.sample{fill:none;stroke:var(--muted);stroke-width:1;opacity:.55}.lad{fill:none;stroke:var(--s2);stroke-width:2;stroke-dasharray:5 3}
.end{stroke:var(--muted);stroke-dasharray:2 3}.lbl{fill:var(--ink);font-size:11px}.cross{stroke:var(--ink);stroke-width:1;opacity:.5}.hit{fill:transparent}
.legend{display:flex;flex-wrap:wrap;gap:12px;font-size:12px;color:var(--muted);margin-bottom:4px}.legend span{display:inline-flex;align-items:center;gap:5px}
.sw{display:inline-block;width:16px;height:10px;border-radius:2px}.sw.b90{background:var(--s1);opacity:.25}.sw.b50{background:var(--s1);opacity:.5}
.sw.med{height:2px;background:var(--s1)}.sw.sample{height:1px;background:var(--muted)}.sw.lad{height:0;border-top:2px dashed var(--s2)}
.tip{position:absolute;pointer-events:none;background:var(--card);border:1px solid var(--line);border-radius:6px;padding:6px 8px;font-size:12px;box-shadow:0 2px 8px #0002;white-space:nowrap}
.note{color:var(--muted);font-size:13px}ul{margin:4px 0 0 18px;padding:0}
</style></head><body><main>
<h1>${esc(title)}</h1><p class="note">${esc(intro)}</p>
<section class="card"><h2>Results</h2>${mdTable(resultsMd)}${actualLine ? `<p class="note">${esc(actualLine)}</p>` : ""}</section>
<div class="grid2">${sections}</div>
<section class="card"><h2>Scenarios</h2><ul>${scenarioLines.map(l => `<li>${esc(l)}</li>`).join("")}</ul></section>
<section class="card"><h2>Inputs used</h2>${mdTable(inputsMd)}<p class="note">Every input is explained in docs/price-model.md. A stress test of your own rules on made-up but history-shaped prices. Not a forecast and not advice.</p></section>
</main>
<script>
const D=${JSON.stringify(data)};
document.querySelectorAll("svg.chart").forEach(svg=>{
  const id=svg.dataset.id,d=D[id],hit=svg.querySelector(".hit"),cross=svg.querySelector(".cross"),tip=document.getElementById("tip-"+id);
  const l=+hit.dataset.l,w=+hit.dataset.w,n=+hit.dataset.n,f=v=>"£"+v.toFixed(2);
  hit.addEventListener("mousemove",e=>{
    const pt=svg.createSVGPoint();pt.x=e.clientX;pt.y=e.clientY;const p=pt.matrixTransform(svg.getScreenCTM().inverse());
    const k=Math.max(1,Math.min(n,Math.round((p.x-l)/w*n)));const b=d.bands[k-1];const X=l+w*k/n;
    cross.setAttribute("x1",X);cross.setAttribute("x2",X);cross.setAttribute("visibility","visible");
    tip.innerHTML="<b>Month "+k+"</b><br>Median "+f(b[2])+"<br>Middle half "+f(b[1])+" to "+f(b[3])+"<br>90% of paths "+f(b[0])+" to "+f(b[4])+(d.ladder[k]?"<br>Ladder rung "+f(d.ladder[k]):"");
    const r=svg.getBoundingClientRect(),c=svg.parentElement.getBoundingClientRect();tip.hidden=false;
    const left=e.clientX-c.left+14;tip.style.left=(left+180>c.width?left-200:left)+"px";tip.style.top=(e.clientY-c.top-20)+"px";});
  hit.addEventListener("mouseleave",()=>{cross.setAttribute("visibility","hidden");tip.hidden=true;});
});
</script></body></html>
`;
}

export function bandsOf(closes, months) {
  const out = [];
  for (let k = 0; k < months; k++) {
    const v = closes.map(c => c[k]).filter(x => x > 0).sort((a, b) => a - b);
    const q = p => { const i = (v.length - 1) * p, lo = Math.floor(i), hi = Math.ceil(i); return v[lo] + (v[hi] - v[lo]) * (i - lo); };
    out.push({ k: k + 1, q05: q(0.05), q25: q(0.25), q50: q(0.5), q75: q(0.75), q95: q(0.95) });
  }
  return out;
}
export { gbp };
