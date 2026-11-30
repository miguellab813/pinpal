// Pinpal relay: the only code that talks to Notion.
// The browser can't call Notion directly (Notion blocks browser requests and the
// key would be exposed), so the page calls this file and this file calls Notion.
//
// Env vars (set in Vercel → Project → Settings → Environment Variables):
//   NOTION_TOKEN  required  your Notion integration secret (starts with "ntn_" or "secret_")
//   APP_PIN       strongly recommended  passcode the page must send; blocks strangers

const NOTION = 'https://api.notion.com/v1';
const VERSION = '2022-06-28';
const DB = {
  vials: process.env.VIALS_DB || 'd44a6364-6dae-4240-b7ab-254952b74fb5',
  doses: process.env.DOSES_DB || 'e9a4cfd0-f326-42af-be97-843aa4f4b929',
  peptides: process.env.PEPTIDES_DB || 'f4021c46-751e-4dfe-ad2a-986f9913b00e',
  protocols: process.env.PROTOCOLS_DB || 'c40dfdb0-fb3d-44aa-a526-24a27eea8812',
};
const FREQS = ['Daily', 'Twice daily', 'Every other day', '3x weekly', 'Weekly', 'Every N days', 'As needed'];
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const YMD = /^\d{4}-\d{2}-\d{2}$/;
const STATUSES = ['Powder', 'Reconstituted', 'Empty', 'Discarded'];
const num = (x, lo, hi) => { const n = Number(x); return x !== null && x !== '' && x !== undefined && n >= lo && n <= hi ? n : null; };
const text = (x, max = 1000) => ({ rich_text: x ? [{ text: { content: String(x).slice(0, max) } }] : [] });
const dateProp = (x) => ({ date: YMD.test(x || '') ? { start: x } : null });
// Run async work a few at a time (Notion allows ~3 requests per second).
async function pool(items, n, fn) {
  const out = []; let i = 0;
  await Promise.all([...Array(Math.min(n, items.length))].map(async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]); } }));
  return out;
}
const SITES = ['Abdomen L', 'Abdomen R', 'Thigh L', 'Thigh R', 'Glute L', 'Glute R', 'Arm L', 'Arm R', 'Other'];
const TODS = ['Morning', 'Afternoon', 'Evening', 'Bedtime'];
const EFFECTS = ['None', 'Redness', 'Itching', 'Nausea', 'Fatigue', 'Other'];
const UUID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;
const norm = (id) => String(id).replace(/-/g, '').toLowerCase();

async function notion(path, method = 'GET', body) {
  const r = await fetch(NOTION + path, {
    method,
    headers: {
      Authorization: `Bearer ${process.env.NOTION_TOKEN}`,
      'Notion-Version': VERSION,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json();
  if (!r.ok) {
    const e = new Error(data.message || `Notion error ${r.status}`);
    e.status = r.status;
    throw e;
  }
  return data;
}

async function queryAll(db, body, maxPages = 3) {
  let out = [], cursor;
  for (let i = 0; i < maxPages; i++) {
    const d = await notion(`/databases/${db}/query`, 'POST', { ...body, start_cursor: cursor });
    out = out.concat(d.results);
    if (!d.has_more) break;
    cursor = d.next_cursor;
  }
  return out;
}

// Turn any Notion property into a plain value.
function val(p) {
  if (!p) return null;
  switch (p.type) {
    case 'title': return p.title.map((t) => t.plain_text).join('');
    case 'rich_text': return p.rich_text.map((t) => t.plain_text).join('');
    case 'number': return p.number;
    case 'select': return p.select ? p.select.name : null;
    case 'multi_select': return p.multi_select.map((o) => o.name);
    case 'date': return p.date ? p.date.start : null;
    case 'relation': return p.relation.map((r) => r.id);
    case 'checkbox': return p.checkbox;
    case 'formula': { const f = p.formula; return f[f.type] ?? null; }
    case 'rollup': {
      const r = p.rollup;
      if (r.type === 'array') return r.array.map(val).flat().filter((x) => x != null);
      return r[r.type] ?? null;
    }
    default: return null;
  }
}
const first = (v) => (Array.isArray(v) ? v[0] ?? null : v);

const toVial = (pg) => {
  const P = pg.properties;
  return {
    id: pg.id,
    name: val(P['Vial']),
    status: val(P['Status']),
    totalMg: val(P['Total (mg)']),
    bac: val(P['BAC Water (mL)']),
    strength: val(P['Strength (mcg/mL)']),
    remMcg: val(P['Remaining (mcg)']),
    remPct: val(P['Remaining %']),
    dosesLeft: val(P['Doses Left']),
    low: val(P['Low Stock']),
    stdIU: first(val(P['Std Dose (IU)'])),
    dot: first(val(P['Dot'])),
    peptideId: first(val(P['Peptide'])),
    order: val(P['Order']),
    mixedOn: val(P['Mixed On']),
    cost: val(P['Cost Paid']),
    vendor: val(P['Vendor']),
    usedBefore: val(P['Used Before Import (mg)']),
    purchased: val(P['Purchased']),
    notes: val(P['Notes']),
  };
};

const toDose = (pg) => {
  const P = pg.properties;
  return {
    id: pg.id,
    title: val(P['Entry']),
    date: val(P['Date']) || pg.created_time,
    iu: val(P['Dose (IU)']),
    mcg: val(P['Dose (mcg)']),
    site: val(P['Site']),
    tod: val(P['Time of Day']),
    se: val(P['Side Effects']) || [],
    notes: val(P['Notes']),
    vialId: first(val(P['Vial'])),
  };
};

const toPeptide = (pg) => {
  const P = pg.properties;
  return {
    id: pg.id,
    name: val(P['Name']),
    dot: val(P['Dot']),
    halfLife: val(P['Half-life (h)']),
    stdIU: val(P['Std Dose (IU)']),
    type: val(P['Type']),
    category: val(P['Category']),
    components: val(P['Components']),
    standardMg: val(P['Standard Vial (mg)']),
    notes: val(P['Notes']),
  };
};

const toProtocol = (pg) => {
  const P = pg.properties;
  return {
    id: pg.id,
    name: val(P['Protocol']),
    peptideId: first(val(P['Peptides'])),
    doseMcg: val(P['Dose (mcg)']),
    frequency: val(P['Frequency']),
    days: val(P['Days']) || [],
    interval: val(P['Interval (days)']),
    tod: val(P['Time of Day']),
    start: val(P['Start Date']),
    end: val(P['End Date']),
    active: !!val(P['Active']),
    notes: val(P['Notes']),
  };
};

// Only touch pages that live in one of our databases.
async function assertParent(id, db) {
  const pg = await notion(`/pages/${id}`);
  if (norm(pg.parent && pg.parent.database_id) !== norm(db)) {
    const e = new Error('That page is not in the expected database.');
    e.status = 403;
    throw e;
  }
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (!process.env.NOTION_TOKEN) return res.status(500).json({ error: 'NOTION_TOKEN is not set in Vercel.' });
    if (process.env.APP_PIN && req.headers['x-pin'] !== process.env.APP_PIN) {
      return res.status(401).json({ error: 'Wrong or missing PIN.' });
    }
    const action = req.query.action;

    if (action === 'load' && req.method === 'GET') {
      const [vials, doses, peptides, protocols] = await Promise.all([
        queryAll(DB.vials, { page_size: 100 }),
        // ~10 weeks of history for weekly totals and half-life charts
        queryAll(DB.doses, { page_size: 100, sorts: [{ property: 'Date', direction: 'descending' }] }, 5),
        queryAll(DB.peptides, { page_size: 100 }),
        queryAll(DB.protocols, { page_size: 100 }),
      ]);
      return res.json({
        vials: vials.map(toVial),
        doses: doses.map(toDose),
        peptides: peptides.map(toPeptide),
        protocols: protocols.map(toProtocol),
      });
    }

    if (action === 'log' && req.method === 'POST') {
      const b = req.body || {};
      const iu = Number(b.iu);
      if (!UUID.test(b.vialId || '')) return res.status(400).json({ error: 'Pick a vial.' });
      if (!(iu > 0 && iu <= 200)) return res.status(400).json({ error: 'Dose must be 1–200 IU.' });
      if (b.site && !SITES.includes(b.site)) return res.status(400).json({ error: 'Unknown site.' });
      const tod = TODS.includes(b.tod) ? b.tod : null;
      const se = (Array.isArray(b.se) ? b.se : []).filter((x) => EFFECTS.includes(x));
      const when = typeof b.date === 'string' && !isNaN(Date.parse(b.date)) ? b.date : new Date().toISOString();
      const title = String(b.title || `${iu} IU`).slice(0, 120);
      const notes = String(b.notes || '').slice(0, 1000);

      const props = {
        Entry: { title: [{ text: { content: title } }] },
        Date: { date: { start: when } },
        'Dose (IU)': { number: iu },
        Vial: { relation: [{ id: b.vialId }] },
        'Side Effects': { multi_select: se.map((name) => ({ name })) },
      };
      if (b.site) props.Site = { select: { name: b.site } };
      if (tod) props['Time of Day'] = { select: { name: tod } };
      if (notes) props.Notes = { rich_text: [{ text: { content: notes } }] };

      const pg = await notion('/pages', 'POST', { parent: { database_id: DB.doses }, properties: props });
      return res.json({ dose: toDose(pg) });
    }

    if (action === 'undo' && req.method === 'POST') {
      const id = (req.body || {}).id;
      if (!UUID.test(id || '')) return res.status(400).json({ error: 'Bad id.' });
      await assertParent(id, DB.doses);
      await notion(`/pages/${id}`, 'PATCH', { archived: true });
      return res.json({ ok: true });
    }

    if (action === 'protocol' && req.method === 'POST') {
      const b = req.body || {};
      const dose = Number(b.doseMcg);
      if (!UUID.test(b.peptideId || '')) return res.status(400).json({ error: 'Pick a peptide.' });
      if (!(dose > 0 && dose < 1e7)) return res.status(400).json({ error: 'Enter a dose.' });
      if (!FREQS.includes(b.frequency)) return res.status(400).json({ error: 'Pick a frequency.' });
      if (!YMD.test(b.start || '')) return res.status(400).json({ error: 'Pick a start date.' });
      if (b.end && !YMD.test(b.end)) return res.status(400).json({ error: 'Bad end date.' });
      const days = (Array.isArray(b.days) ? b.days : []).filter((d) => DAYS.includes(d));
      const interval = Number(b.interval);
      const props = {
        Protocol: { title: [{ text: { content: String(b.name || 'Protocol').slice(0, 120) } }] },
        Peptides: { relation: [{ id: b.peptideId }] },
        'Dose (mcg)': { number: dose },
        Frequency: { select: { name: b.frequency } },
        Days: { multi_select: days.map((name) => ({ name })) },
        'Interval (days)': { number: interval >= 1 && interval <= 60 ? interval : null },
        'Time of Day': { select: TODS.includes(b.tod) ? { name: b.tod } : null },
        'Start Date': { date: { start: b.start } },
        'End Date': { date: b.end ? { start: b.end } : null },
        Active: { checkbox: b.active !== false },
        Notes: { rich_text: b.notes ? [{ text: { content: String(b.notes).slice(0, 1000) } }] : [] },
        Type: { select: { name: 'Single' } },
      };
      let pg;
      if (b.id) {
        if (!UUID.test(b.id)) return res.status(400).json({ error: 'Bad id.' });
        await assertParent(b.id, DB.protocols);
        pg = await notion(`/pages/${b.id}`, 'PATCH', { properties: props });
      } else {
        pg = await notion('/pages', 'POST', { parent: { database_id: DB.protocols }, properties: props });
      }
      return res.json({ protocol: toProtocol(pg) });
    }

    if (action === 'vial' && req.method === 'POST') {
      const b = req.body || {};
      if (!UUID.test(b.peptideId || '')) return res.status(400).json({ error: 'Pick a compound.' });
      if (!STATUSES.includes(b.status)) return res.status(400).json({ error: 'Pick a status.' });
      const totalMg = num(b.totalMg, 0.001, 1e6);
      if (totalMg == null) return res.status(400).json({ error: 'Enter mg per vial.' });
      const props = {
        Peptide: { relation: [{ id: b.peptideId }] },
        Status: { select: { name: b.status } },
        'Total (mg)': { number: totalMg },
        'BAC Water (mL)': { number: num(b.bac, 0.01, 100) },
        'Mixed On': dateProp(b.mixedOn),
        Purchased: dateProp(b.purchased),
        'Cost Paid': { number: num(b.cost, 0, 1e5) },
        Vendor: text(b.vendor, 200),
        Notes: text(b.notes),
      };
      if (b.usedBefore !== undefined) props['Used Before Import (mg)'] = { number: num(b.usedBefore, 0, 1e6) };
      if (b.id) {
        if (!UUID.test(b.id)) return res.status(400).json({ error: 'Bad id.' });
        await assertParent(b.id, DB.vials);
        props.Vial = { title: [{ text: { content: String(b.name || 'Vial').slice(0, 120) } }] };
        const pg = await notion(`/pages/${b.id}`, 'PATCH', { properties: props });
        return res.json({ vials: [toVial(pg)] });
      }
      const names = (Array.isArray(b.names) ? b.names : [b.name]).filter(Boolean).slice(0, 10);
      if (!names.length) return res.status(400).json({ error: 'Name the vial.' });
      const pages = await pool(names, 3, (name, i) => notion('/pages', 'POST', {
        parent: { database_id: DB.vials },
        properties: { ...props, Vial: { title: [{ text: { content: String(name).slice(0, 120) } }] },
          Order: { number: num(b.order, -1e6, 1e6) } },
      }));
      return res.json({ vials: pages.map(toVial) });
    }

    if (action === 'vial-order' && req.method === 'POST') {
      const items = ((req.body || {}).items || []).filter((x) => UUID.test(x.id || '') && Number.isFinite(Number(x.order))).slice(0, 60);
      await pool(items, 3, (x) => notion(`/pages/${x.id}`, 'PATCH', { properties: { Order: { number: Number(x.order) } } }));
      return res.json({ ok: true, updated: items.length });
    }

    if (action === 'peptide' && req.method === 'POST') {
      const b = req.body || {};
      const name = String(b.name || '').trim().slice(0, 120);
      if (!name) return res.status(400).json({ error: 'Name the compound.' });
      const props = {
        Name: { title: [{ text: { content: name } }] },
        Dot: { select: b.dot ? { name: String(b.dot).slice(0, 60) } : null },
        'Half-life (h)': { number: num(b.halfLife, 0.001, 10000) },
        'Std Dose (IU)': { number: num(b.stdIU, 0.1, 200) },
        'Standard Vial (mg)': { number: num(b.standardMg, 0.001, 1e6) },
        Components: text(b.components, 500),
        Type: { select: { name: b.components ? 'Blend' : 'Single' } },
      };
      if (b.notes !== undefined) props.Notes = text(b.notes);
      let pg;
      if (b.id) {
        if (!UUID.test(b.id)) return res.status(400).json({ error: 'Bad id.' });
        await assertParent(b.id, DB.peptides);
        pg = await notion(`/pages/${b.id}`, 'PATCH', { properties: props });
      } else {
        pg = await notion('/pages', 'POST', { parent: { database_id: DB.peptides }, properties: props });
      }
      return res.json({ peptide: toPeptide(pg) });
    }

    if (action === 'protocol-delete' && req.method === 'POST') {
      const id = (req.body || {}).id;
      if (!UUID.test(id || '')) return res.status(400).json({ error: 'Bad id.' });
      await assertParent(id, DB.protocols);
      await notion(`/pages/${id}`, 'PATCH', { archived: true });
      return res.json({ ok: true });
    }

    return res.status(404).json({ error: 'Unknown action.' });
  } catch (e) {
    return res.status(e.status && e.status < 500 ? e.status : 502).json({ error: e.message });
  }
};
