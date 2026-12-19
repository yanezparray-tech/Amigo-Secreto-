// Servidor del amigo secreto (Vercel Serverless Function)
// Guarda los datos en Upstash Redis y valida los PIN en el servidor.
const crypto = require('crypto');

const URL_ = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
const TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
const KEY = 'amigo:2026';

async function redis(cmds) {
  const r = await fetch(URL_ + '/pipeline', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + TOKEN },
    body: JSON.stringify(cmds),
  });
  const j = await r.json();
  return j.map(x => x.result);
}

async function all() {
  const [flat] = await redis([['HGETALL', KEY]]);
  const out = [];
  for (let i = 0; i < (flat || []).length; i += 2) out.push(JSON.parse(flat[i + 1]));
  return out.sort((a, b) => a.name.localeCompare(b.name, 'es'));
}

const put = p => ['HSET', KEY, p.id, JSON.stringify(p)];
const hash = (id, pin) =>
  crypto.createHash('sha256').update('as26|' + id + '|' + pin + '|' + (process.env.ADMIN_CODE || '')).digest('hex');

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// Un solo ciclo: cada persona le regala a la siguiente. Nadie se saca a sí mismo.
function build(names) {
  const ids = names.map((_, i) => 'p' + i);
  const order = shuffle(ids.slice());
  const to = {};
  order.forEach((id, i) => (to[id] = order[(i + 1) % order.length]));
  return names.map((name, i) => ({ id: ids[i], name, giveTo: to[ids[i]], wishes: [], pinHash: '', spun: false }));
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Método no permitido' });
  if (!URL_ || !TOKEN) return res.status(500).json({ error: 'Falta conectar la base de datos (Upstash Redis).' });
  const b = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
  const fail = (c, m) => res.status(c).json({ error: m });
  const isAdmin = !!process.env.ADMIN_CODE && b.code === process.env.ADMIN_CODE;

  try {
    const people = await all();
    const me = people.find(p => p.id === b.id);

    switch (b.action) {
      case 'list':
        return res.json({ people: people.map(p => ({ id: p.id, name: p.name, done: !!p.pinHash, spun: !!p.spun })) });

      case 'save': {
        if (!me) return fail(404, 'Persona no encontrada.');
        if (me.pinHash) return fail(400, 'Ya anotaste tus deseos. Si olvidaste tu PIN, pídele al organizador que borre tu registro.');
        const w = Array.isArray(b.wishes) ? b.wishes.map(x => String(x).trim().slice(0, 80)) : [];
        if (w.length !== 3 || w.some(x => !x)) return fail(400, 'Escribe los 3 deseos.');
        if (!/^\d{4}$/.test(String(b.pin))) return fail(400, 'El PIN debe tener 4 números.');
        me.wishes = w;
        me.pinHash = hash(me.id, String(b.pin));
        await redis([put(me)]);
        return res.json({ ok: true });
      }

      case 'spin': {
        if (!me) return fail(404, 'Persona no encontrada.');
        if (!me.pinHash) return fail(400, 'Primero anota tus 3 deseos en la pestaña 1.');
        if (hash(me.id, String(b.pin)) !== me.pinHash) return fail(401, 'PIN incorrecto.');
        const missing = people.filter(p => !p.pinHash).length;
        if (missing) return fail(400, `Aún faltan ${missing} persona(s) por anotar sus deseos.`);
        const t = people.find(p => p.id === me.giveTo);
        if (!t) return fail(500, 'El sorteo no está listo. Avisa al organizador.');
        if (!me.spun) { me.spun = true; await redis([put(me)]); }
        return res.json({ target: { name: t.name, wishes: t.wishes } });
      }

      case 'check':
        return isAdmin ? res.json({ ok: true }) : fail(401, 'Código incorrecto.');

      case 'load': {
        if (!isAdmin) return fail(401, 'Código incorrecto.');
        const names = [...new Set((b.names || []).map(s => String(s).trim()).filter(Boolean))];
        if (names.length < 3) return fail(400, 'Escribe al menos 3 nombres.');
        await redis([['DEL', KEY], ...build(names).map(put)]);
        return res.json({ ok: true, total: names.length });
      }

      case 'remove': {
        if (!isAdmin) return fail(401, 'Código incorrecto.');
        if (!me) return fail(404, 'Persona no encontrada.');
        if (me.spun) return fail(400, 'Esa persona ya giró; no se puede borrar.');
        me.wishes = []; me.pinHash = '';
        await redis([put(me)]);
        return res.json({ ok: true });
      }

      case 'reset': {
        if (!isAdmin) return fail(401, 'Código incorrecto.');
        await redis([['DEL', KEY], ...build(people.map(p => p.name)).map(put)]);
        return res.json({ ok: true });
      }

      default:
        return fail(400, 'Acción desconocida.');
    }
  } catch (e) {
    return fail(500, 'Error del servidor.');
  }
};
