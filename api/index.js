// PriorPilot — prior-authorization workspace for small medical practices
const express = require('express');
const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = process.env.DATA_DIR || (process.env.VERCEL ? '/tmp/priorpilot-data' : path.join(__dirname, '..', 'data'));
fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'priorpilot.db'));
db.exec(`
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS workspaces (slug TEXT PRIMARY KEY, practice TEXT NOT NULL, created_at TEXT DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS pas (id INTEGER PRIMARY KEY AUTOINCREMENT, ws TEXT NOT NULL, patient_ref TEXT NOT NULL, service TEXT NOT NULL, category TEXT NOT NULL, payer TEXT NOT NULL, urgency TEXT DEFAULT 'standard', status TEXT DEFAULT 'preparing', submitted_at TEXT, decided_at TEXT, outcome TEXT DEFAULT '', notes TEXT DEFAULT '', created_at TEXT DEFAULT (datetime('now')));
`);

const CATS = {
  imaging: { label: 'Advanced imaging (MRI/CT/PET)', checks: ['Order includes CPT code and ICD-10 diagnosis linkage', 'Documented failure of conservative treatment (dates + modalities)', 'Relevant prior imaging reports attached', 'Clinical notes from last visit attached', 'Site-of-service justification if hospital-based'] },
  medication: { label: 'Specialty medication', checks: ['Formulary status checked; step-therapy history documented', 'Diagnosis with ICD-10 and lab values supporting criteria', 'Prior medications tried with dates, doses, outcomes', 'Prescriber attestation and NPI included', 'Quantity/frequency matches plan limits'] },
  procedure: { label: 'Surgery / procedure', checks: ['CPT codes with laterality and units', 'Conservative care timeline documented', 'Operative candidate assessment attached', 'Facility and surgeon NPIs listed', 'Assistant surgeon justification if billed'] },
  dme: { label: 'DME / equipment', checks: ['Face-to-face encounter note within required window', 'Standard written order complete', 'Medical necessity per LCD/NCD criteria cited', 'Supplier accreditation details', 'Rental vs purchase justification'] },
  therapy: { label: 'PT/OT/behavioral therapy', checks: ['Initial evaluation with objective baselines', 'Treatment plan with frequency and duration', 'Progress measures for continued auth', 'Physician referral where plan requires', 'Visit count vs plan-year limits checked'] },
};
const STATUSES = ['preparing', 'submitted', 'pended_info', 'approved', 'denied', 'appealing'];

const q = {
  ws: db.prepare('SELECT * FROM workspaces WHERE slug=?'),
  newWs: db.prepare('INSERT INTO workspaces (slug, practice) VALUES (?,?)'),
  pas: db.prepare('SELECT * FROM pas WHERE ws=? ORDER BY id DESC'),
  pa: db.prepare('SELECT * FROM pas WHERE id=? AND ws=?'),
  addPa: db.prepare('INSERT INTO pas (ws, patient_ref, service, category, payer, urgency, notes) VALUES (?,?,?,?,?,?,?)'),
  setStatus: db.prepare(`UPDATE pas SET status=?, submitted_at=CASE WHEN ?='submitted' THEN datetime('now') ELSE submitted_at END, decided_at=CASE WHEN ? IN ('approved','denied') THEN datetime('now') ELSE decided_at END WHERE id=? AND ws=?`),
};

function seed() {
  if (q.ws.get('demo')) return;
  q.newWs.run('demo', 'Cedar Family Medicine');
  q.addPa.run('demo', 'Pt #4821', 'Lumbar MRI without contrast (CPT 72148)', 'imaging', 'BlueCross PPO', 'standard', '6 weeks PT completed, radiculopathy persists.');
  q.addPa.run('demo', 'Pt #5117', 'Dupixent 300mg q2w', 'medication', 'UnitedHealthcare', 'standard', 'Step therapy: topical steroids + cyclosporine failed.');
  q.addPa.run('demo', 'Pt #4990', 'Knee arthroscopy (CPT 29881)', 'procedure', 'Aetna HMO', 'urgent', 'Locked meniscus; conservative care exhausted.');
  db.prepare(`UPDATE pas SET status='submitted', submitted_at=datetime('now','-3 days') WHERE id=1`).run();
  db.prepare(`UPDATE pas SET status='denied', submitted_at=datetime('now','-9 days'), decided_at=datetime('now','-2 days'), outcome='Denied: insufficient documentation of step therapy duration.' WHERE id=2`).run();
}
seed();

// Deterministic "appeal letter" generator (LLM-adapter ready: set ANTHROPIC_API_KEY and swap in llm() call)
function appealLetter(pa) {
  const c = CATS[pa.category];
  return `[Practice letterhead]

RE: First-level appeal — ${pa.service}
Patient reference: ${pa.patient_ref} · Payer: ${pa.payer}

To the Medical Review Department:

We are appealing the adverse determination on the above-referenced prior authorization. The denial does not reflect the clinical record submitted, and we ask that it be overturned on reconsideration for the following reasons:

1. Medical necessity is established in the attached documentation. ${pa.notes || 'The clinical notes document the indication, history, and treatment rationale.'}
2. The request satisfies the plan's published criteria for ${c.label.toLowerCase()}, including: ${c.checks.slice(0, 3).map(s => s.toLowerCase()).join('; ')}.
3. Delay of this service risks deterioration of the patient's condition and contradicts the timely-access requirements applicable to this plan. Per the AMA's 2025 physician survey, 94% of physicians report prior authorization delays care — we ask that this appeal be processed within the expedited window given the documented clinical urgency (${pa.urgency}).

We request a peer-to-peer review with a physician of the same specialty should this appeal not be resolved on the written record. Please treat this letter and its attachments as a complete first-level appeal.

Sincerely,
[Physician name, credentials, NPI]
Enclosures: clinical notes, prior treatment record, plan criteria checklist`;
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const CSS = `
:root{--bg:#f4f7fb;--panel:#fff;--line:#dbe4f0;--ink:#14263c;--dim:#5d7189;--blue:#1665c0;--blue-dark:#0d3f78;--soft:#e3edfa;--green:#1e8e5a;--green-soft:#e2f5eb;--red:#c33d51;--red-soft:#fae5e9;--amber:#b7791f;--amber-soft:#fbf1dc;--font:"Avenir Next","Segoe UI",-apple-system,Helvetica,Arial,sans-serif}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font-family:var(--font);line-height:1.55}
a{color:var(--blue);text-decoration:none}a:hover{text-decoration:underline}
.wrap{max-width:1020px;margin:0 auto;padding:0 22px}
nav{background:var(--blue-dark);color:#fff}nav .wrap{display:flex;align-items:center;gap:22px;height:60px}
.logo{font-weight:800;font-size:1.15rem;color:#fff;display:flex;align-items:center;gap:9px}.logo:hover{text-decoration:none}
.mark{width:24px;height:24px;border-radius:7px;background:#6db3f2;color:var(--blue-dark);display:inline-flex;align-items:center;justify-content:center;font-weight:800;font-size:.8rem}
nav a.nl{color:#bcd6f5}.spacer{flex:1}
.btn{display:inline-block;background:var(--blue);color:#fff;font-weight:700;padding:10px 18px;border-radius:8px;border:none;font-size:.95rem;cursor:pointer;font-family:var(--font)}
.btn:hover{filter:brightness(1.1);text-decoration:none}.btn.ghost{background:transparent;border:1.5px solid var(--line);color:var(--ink)}nav .btn.ghost{color:#fff;border-color:#39619b}.btn.small{padding:6px 12px;font-size:.85rem}
.hero{background:linear-gradient(160deg,var(--blue-dark),#1665c0 135%);color:#fff;padding:76px 0 66px}
.hero h1{font-size:2.7rem;line-height:1.12;letter-spacing:-.02em;margin:0 0 16px;max-width:680px}.hero h1 em{font-style:normal;color:#6db3f2}
.hero p{color:#bcd6f5;font-size:1.13rem;max-width:600px;margin:0 0 26px}
.statrow{display:flex;gap:40px;flex-wrap:wrap;margin-top:36px}.statrow b{display:block;font-size:1.6rem;color:#6db3f2}.statrow span{color:#bcd6f5;font-size:.88rem}
.panel{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:24px;margin-top:18px}.panel h3{margin-top:0}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(250px,1fr));gap:16px;margin-top:26px}
.kicker{text-transform:uppercase;letter-spacing:.12em;font-size:.75rem;font-weight:700;color:var(--blue);margin:40px 0 6px}
h2.t{font-size:1.7rem;margin:0 0 10px;letter-spacing:-.01em}
input,select,textarea{width:100%;padding:10px 12px;border:1.5px solid var(--line);border-radius:8px;font-size:.95rem;font-family:var(--font);background:#fff;color:var(--ink)}
textarea{min-height:80px;resize:vertical}input:focus,select:focus,textarea:focus{outline:none;border-color:var(--blue)}
label.f{display:block;font-weight:700;font-size:.85rem;margin:12px 0 5px;color:var(--dim)}
table{width:100%;border-collapse:collapse;font-size:.92rem}
th{text-align:left;color:var(--dim);font-size:.75rem;text-transform:uppercase;letter-spacing:.06em;padding:8px 10px;border-bottom:1.5px solid var(--line)}
td{padding:10px;border-bottom:1px solid var(--line)}
.tag{display:inline-block;padding:2px 10px;border-radius:99px;font-size:.75rem;font-weight:700}
.tag.blue{background:var(--soft);color:var(--blue)}.tag.green{background:var(--green-soft);color:var(--green)}.tag.red{background:var(--red-soft);color:var(--red)}.tag.amber{background:var(--amber-soft);color:var(--amber)}.tag.dim{background:#e8edf5;color:var(--dim)}
.checklist{list-style:none;padding:0;margin:10px 0 0;display:flex;flex-direction:column;gap:8px}
.checklist li{display:flex;gap:10px;align-items:flex-start;background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:10px 13px;font-size:.9rem}
pre.doc{background:var(--bg);border:1px solid var(--line);border-radius:9px;padding:18px;white-space:pre-wrap;font-family:var(--font);font-size:.9rem;line-height:1.6}
.footer{color:var(--dim);font-size:.85rem;border-top:1px solid var(--line);margin-top:70px;padding:30px 0}
@media(max-width:640px){.hero h1{font-size:2rem}}`;
const page = (title, body, ws) => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<meta name="description" content="PriorPilot — the prior-authorization workspace for small medical practices. Payer-ready checklists, status tracking, and AI appeal letters.">
<link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'><rect width='24' height='24' rx='6' fill='%230d3f78'/><path d='M12 5v14M5 12h14' stroke='%236db3f2' stroke-width='3.4' stroke-linecap='round'/></svg>">
<style>${CSS}</style></head><body>
<nav><div class="wrap"><a class="logo" href="/"><span class="mark">✚</span>PriorPilot</a>
${ws ? `<a class="nl" href="/w/${esc(ws)}">Dashboard</a>` : ''}
<div class="spacer"></div><a class="nl" href="/whitepaper">Whitepaper</a><a class="btn ghost small" href="/#start">New workspace</a></div></nav>
${body}
<div class="footer"><div class="wrap"><b style="color:var(--ink)">PriorPilot</b> — get to "approved" faster. Demo deployment: no PHI — use patient reference numbers only; data may reset periodically; not medical or billing advice. <a href="/w/demo">Explore the demo →</a></div></div></body></html>`;

const app = express();
app.use(express.urlencoded({ extended: true }));

app.get('/', (req, res) => res.send(page('PriorPilot — prior auth without the fax-machine misery', `
<div class="hero"><div class="wrap">
<h1>Prior authorization is stealing <em>13 hours a week</em> from your practice.</h1>
<p>The average physician's team handles ~40 prior auths a week, and 94% of physicians say PA delays care. PriorPilot gives small practices what health systems build in-house: payer-ready documentation checklists, a live status board, and instant AI-drafted appeal letters.</p>
<a class="btn" href="#start" style="background:#6db3f2;color:#0d3f78">Start your PA workspace</a> &nbsp; <a class="btn ghost" href="/w/demo" style="color:#fff">See live demo</a>
<div class="statrow">
<div><b>~40</b><span>prior auths per physician per week (AMA)</span></div>
<div><b>13 hrs</b><span>weekly staff time consumed (AMA)</span></div>
<div><b>94%</b><span>of physicians report PA delays care (AMA)</span></div>
<div><b>81%</b><span>of denials overturned when appealed properly</span></div>
</div></div></div>
<div class="wrap">
<div class="kicker">How it works</div><h2 class="t">Submit complete. Track everything. Appeal instantly.</h2>
<div class="grid">
<div class="panel"><h3>1 · Build a complete request</h3><p style="color:var(--dim)">Category-specific documentation checklists (imaging, specialty meds, procedures, DME, therapy) so requests go out complete the first time — incomplete submissions are the #1 cause of pends and denials.</p></div>
<div class="panel"><h3>2 · Track every PA in one board</h3><p style="color:var(--dim)">Preparing → submitted → pended → decided. Nothing lives in a fax cover sheet or a sticky note again; urgent cases are flagged before they breach timelines.</p></div>
<div class="panel"><h3>3 · Appeal with one click</h3><p style="color:var(--dim)">Denied? PriorPilot drafts a structured first-level appeal letter from the case record — cite-ready, peer-to-peer request included. Most denials die from exhaustion, not merit.</p></div>
</div>
<div class="kicker" id="start">Start now</div><h2 class="t">Create your workspace</h2>
<div class="panel" style="max-width:460px">
<form method="post" action="/workspaces">
<label class="f">Practice name</label><input name="practice" required maxlength="80" placeholder="Cedar Family Medicine">
<p style="color:var(--dim);font-size:.85rem">Private workspace URL, no signup. Use patient reference numbers, never PHI, in this demo. Free in beta; $99/mo per practice after.</p>
<button class="btn">Create workspace</button></form></div></div>`)));

app.post('/workspaces', (req, res) => {
  const practice = (req.body.practice || '').trim().slice(0, 80);
  if (!practice) return res.redirect('/');
  const slug = crypto.randomBytes(5).toString('hex');
  q.newWs.run(slug, practice);
  res.redirect(`/w/${slug}`);
});

function loadWs(req, res, next) {
  req.ws = q.ws.get(req.params.slug);
  if (!req.ws) return res.status(404).send(page('Not found', `<div class="wrap" style="padding-top:40px"><div class="panel">Workspace not found. <a href="/">Home</a></div></div>`));
  next();
}

const STATUS_TAG = { preparing: 'dim', submitted: 'blue', pended_info: 'amber', approved: 'green', denied: 'red', appealing: 'amber' };

app.get('/w/:slug', loadWs, (req, res) => {
  const pas = q.pas.all(req.ws.slug);
  const open = pas.filter(p => !['approved','denied'].includes(p.status)).length;
  const denied = pas.filter(p => p.status === 'denied').length;
  res.send(page(`${req.ws.practice} · PriorPilot`, `
<div class="wrap" style="padding-top:36px">
<div class="kicker">PA workspace</div><h2 class="t">${esc(req.ws.practice)}</h2>
<p style="color:var(--dim)">Private link: <code>/w/${esc(req.ws.slug)}</code> · ${pas.length} total · ${open} open · ${denied} denied (appeal them!)</p>
<div class="panel"><h3>Prior authorizations</h3>
${pas.length ? `<table><tr><th>Patient ref</th><th>Service</th><th>Payer</th><th>Urgency</th><th>Status</th><th></th></tr>
${pas.map(p => `<tr><td><b>${esc(p.patient_ref)}</b></td><td>${esc(p.service)}</td><td style="color:var(--dim)">${esc(p.payer)}</td>
<td>${p.urgency === 'urgent' ? '<span class="tag red">urgent</span>' : '<span class="tag dim">standard</span>'}</td>
<td><span class="tag ${STATUS_TAG[p.status]}">${p.status.replace('_', ' ')}</span></td>
<td><a href="/w/${esc(req.ws.slug)}/pa/${p.id}">Open →</a></td></tr>`).join('')}</table>` : '<p style="color:var(--dim)">No PAs yet — add your first below.</p>'}
<form method="post" action="/w/${esc(req.ws.slug)}/pas" style="display:flex;gap:10px;flex-wrap:wrap;margin-top:16px;align-items:flex-end">
<div style="min-width:110px"><label class="f">Patient ref</label><input name="patient_ref" required placeholder="Pt #1234"></div>
<div style="flex:2;min-width:180px"><label class="f">Service (incl. CPT)</label><input name="service" required></div>
<div style="min-width:170px"><label class="f">Category</label><select name="category">${Object.entries(CATS).map(([k,v])=>`<option value="${k}">${v.label}</option>`).join('')}</select></div>
<div style="min-width:130px"><label class="f">Payer</label><input name="payer" required></div>
<div style="min-width:110px"><label class="f">Urgency</label><select name="urgency"><option>standard</option><option>urgent</option></select></div>
<button class="btn">Add PA</button></form></div></div>`, req.ws.slug));
});

app.post('/w/:slug/pas', loadWs, (req, res) => {
  const { patient_ref, service, category, payer, urgency, notes } = req.body;
  if (patient_ref && service && CATS[category] && payer) {
    const id = q.addPa.run(req.ws.slug, patient_ref.slice(0, 40), service.slice(0, 140), category, payer.slice(0, 60), urgency === 'urgent' ? 'urgent' : 'standard', (notes || '').slice(0, 1000)).lastInsertRowid;
    return res.redirect(`/w/${req.ws.slug}/pa/${id}`);
  }
  res.redirect(`/w/${req.ws.slug}`);
});

app.get('/w/:slug/pa/:id', loadWs, (req, res) => {
  const pa = q.pa.get(Number(req.params.id), req.ws.slug);
  if (!pa) return res.redirect(`/w/${req.ws.slug}`);
  const c = CATS[pa.category];
  res.send(page(`${pa.patient_ref} · PriorPilot`, `
<div class="wrap" style="padding-top:36px;max-width:860px">
<div class="kicker"><a href="/w/${esc(req.ws.slug)}">← ${esc(req.ws.practice)}</a></div>
<h2 class="t">${esc(pa.service)}</h2>
<p style="color:var(--dim)">${esc(pa.patient_ref)} · ${esc(pa.payer)} · ${c.label} · <span class="tag ${STATUS_TAG[pa.status]}">${pa.status.replace('_',' ')}</span>${pa.outcome ? ` · <span style="color:var(--red)">${esc(pa.outcome)}</span>` : ''}</p>
<div class="panel"><h3>Submission checklist — ${c.label}</h3>
<p style="color:var(--dim);font-size:.9rem">Incomplete submissions are the top cause of pends and denials. Confirm every item before submitting:</p>
<ul class="checklist">${c.checks.map(x => `<li>☐ &nbsp;${x}</li>`).join('')}</ul>
${pa.notes ? `<p style="color:var(--dim);font-size:.92rem"><b>Clinical notes:</b> ${esc(pa.notes)}</p>` : ''}</div>
<div class="panel"><h3>Update status</h3>
<form method="post" action="/w/${esc(req.ws.slug)}/pa/${pa.id}/status" style="display:flex;gap:12px;align-items:flex-end;flex-wrap:wrap">
<div style="min-width:180px"><label class="f">Status</label><select name="status">${STATUSES.map(s => `<option ${s===pa.status?'selected':''}>${s}</option>`).join('')}</select></div>
<button class="btn">Update</button></form>
<p style="color:var(--dim);font-size:.85rem;margin-bottom:0">${pa.submitted_at ? `Submitted ${esc(pa.submitted_at)} UTC.` : 'Not yet submitted.'} ${pa.decided_at ? `Decided ${esc(pa.decided_at)} UTC.` : ''}</p></div>
${pa.status === 'denied' || pa.status === 'appealing' ? `
<div class="panel" style="border-color:var(--blue)"><h3>⚡ AI-drafted first-level appeal</h3>
<p style="color:var(--dim);font-size:.9rem">Generated from this case record — review, personalize, attach documentation, and send. (Demo uses PriorPilot's deterministic drafting engine; connect a model API key for fully generative drafts.)</p>
<pre class="doc">${esc(appealLetter(pa))}</pre></div>` : ''}
</div>`, req.ws.slug));
});

app.post('/w/:slug/pa/:id/status', loadWs, (req, res) => {
  if (STATUSES.includes(req.body.status)) q.setStatus.run(req.body.status, req.body.status, req.body.status, Number(req.params.id), req.ws.slug);
  res.redirect(`/w/${req.ws.slug}/pa/${req.params.id}`);
});

const WHITEPAPER = `PRIORPILOT — WHITEPAPER
Prior authorization for the practices nobody builds software for · July 2026

THE PROBLEM
Prior authorization is US healthcare's most-hated workflow. The AMA's 2025 physician survey found practices complete roughly 40 prior authorizations per physician per week, consuming about 13 hours of physician/staff time; 94% of physicians report PA delays patient care, and most practices have staff who work on nothing else. Health systems attack this with enterprise revenue-cycle platforms and payer integrations. The 200,000+ small and independent US practices get fax machines, payer portals, and sticky notes.
The economics are brutal for exactly the practices least able to absorb them: every incomplete submission becomes a pend or denial, every denial an hour-long phone tree, and most denials are never appealed — even though the majority of properly-appealed denials are overturned.

THE SOLUTION
PriorPilot is a PA workspace a practice manager can adopt in one afternoon:
- Category-specific submission checklists (advanced imaging, specialty medication, procedures, DME, therapy) encoding what payers actually pend for — so requests go out complete the first time.
- A live status board for every PA: preparing, submitted, pended, approved, denied, appealing — with urgent cases flagged.
- One-click AI-drafted first-level appeal letters built from the case record, with peer-to-peer review requests included. In production, drafting connects to an LLM with practice-approved templates; the demo ships with a deterministic drafting engine.
- No PHI required: patient reference numbers keep the demo HIPAA-conservative; production deploys under a BAA.

WHY NOW
CMS rules effective 2026-2027 force payers to speed up and digitize PA (72-hour urgent decisions, APIs, denial-reason transparency) — practices that track and appeal systematically will benefit first. AI makes appeal drafting nearly free. And consolidation pressure means independent practices need enterprise-grade back office at SMB prices to stay independent.

MARKET
~236,000 physician practices in the US; >100,000 with 1–5 physicians. At $99–$299/mo, the small-practice segment alone is a $500M+ ARR opportunity, before dental, vision, and behavioral-health expansion. Buyer: practice manager; champion: the physician who hates PA most.

BUSINESS MODEL
$99/mo per practice (tracker + checklists + appeals), $299/mo with payer-portal integrations and analytics. Channel: practice-management consultants and MSOs.

SOURCES
- AMA prior authorization physician survey (2025): ama-assn.org/practice-management/prior-authorization/ama-prior-authorization-physician-survey
- AMA: ~40 PAs/week: ama-assn.org/practice-management/prior-authorization/fixing-prior-auth-nearly-40-prior-authorizations-week-way
- AMA 2026 release: reform pledge falls short: ama-assn.org/press-center/ama-press-releases/ama-survey-prior-authorization-reform-pledge-falls-short-physicians
- Medical Economics (2026): the promise of AI in PA: medicaleconomics.com/view/prior-authorization-history-burden-ai-future`;

app.get('/whitepaper', (req, res) => res.send(page('Whitepaper · PriorPilot', `<div class="wrap" style="padding-top:36px;max-width:760px"><div class="panel"><pre class="doc">${esc(WHITEPAPER)}</pre></div></div>`)));
app.use((req, res) => res.status(404).send(page('Not found', `<div class="wrap" style="padding-top:60px"><div class="panel">Page not found. <a href="/">Home</a></div></div>`)));

if (require.main === module) app.listen(process.env.PORT || 3011, () => console.log('PriorPilot on :' + (process.env.PORT || 3011)));
module.exports = app;
