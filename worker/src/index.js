// Servidor do Competitivo do StepOn (Cloudflare Worker + KV).
// Cada app publica o resumo das próprias corridas; qualquer app lê o de todos.
// Amigos: pedido por ID do Intervals, que só vale depois que o outro aceita (guardado em 'f:<id>').
// A chave do Intervals só serve para provar que o atleta é quem diz ser: é conferida no Intervals e descartada, nunca é gravada.

const OAUTH_ID = '1688'; // ID público do app no Intervals (não é segredo)
const ORIGENS = ['https://igordejesusp.github.io', 'http://localhost:8768'];
const MAXPED = 100; // pedidos pendentes por pessoa
const RLIM = new Map(), RCACHE = new Map(); // limite e cache das rotas a pé
const LIMITE = 700_000; // tamanho máximo do resumo de um atleta (bytes)

const cors = (req) => {
  const o = req.headers.get('Origin') || '';
  return {
    'Access-Control-Allow-Origin': ORIGENS.includes(o) ? o : ORIGENS[0],
    'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,X-Atleta,X-Chave,X-Token',
    'Vary': 'Origin',
    // o navegador não adivinha tipo de arquivo, não vaza o endereço de origem e não deixa a API ser embutida em outra página
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
  };
};
const json = (req, obj, status = 200, extra = {}) =>
  new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', ...cors(req), ...extra } });

// confere no Intervals se a chave pertence ao atleta
// aceita os dois jeitos: chave de API (Basic) ou o token do login do Intervals (Bearer)
const CONF = new Map(); // quem já foi conferido nos últimos 10 min (evita esperar o Intervals a cada toque)
async function confere(athlete, key, token) {
  if (!/^i\d{1,12}$/.test(athlete || '') || !(key || token)) return null;
  const ck = athlete + '|' + (token ? 'T' + token : 'K' + key), hit = CONF.get(ck);
  if (hit && Date.now() - hit.t < 600e3) return hit.a;
  const auth = { Authorization: token ? 'Bearer ' + token : 'Basic ' + btoa('API_KEY:' + key) };
  const pega = async (quem) => {
    const ctl = new AbortController(), tm = setTimeout(() => ctl.abort(), 9000);
    try { const r = await fetch('https://intervals.icu/api/v1/athlete/' + quem, { headers: auth, signal: ctl.signal }); return { st: r.status, a: r.ok ? await r.json().catch(() => null) : null }; }
    catch (e) { return { st: 0, a: null }; } finally { clearTimeout(tm); }
  };
  // segurança (22/12/2026): /athlete/0 = o DONO desta chave ou token. Perguntar pelo atleta não basta: a chave de um treinador também lê os atletas dele.
  let ok = null;
  const d = await pega('0');
  if (d.st === 200 && d.a) ok = d.a.id === athlete ? d.a : null; // dono certo entra; outra pessoa (treinador, seguidor) é recusada
  else if (d.st === 401 || d.st === 403) ok = null; // credencial inválida
  else { const v = await pega(athlete); ok = v.st === 200 && v.a && v.a.id === athlete ? v.a : null; } // o Intervals não entendeu o "0": volta à conferência antiga em vez de trancar a pessoa
  if (ok) { if (CONF.size > 300) CONF.clear(); CONF.set(ck, { a: ok, t: Date.now() }); }
  return ok;
}

async function todos(env) {
  const out = [];
  let cursor;
  do {
    const l = await env.BR.list({ prefix: 'a:', cursor });
    const vals = await Promise.all(l.keys.map((k) => env.BR.get(k.name, 'json')));
    vals.forEach((v) => v && out.push(v));
    cursor = l.list_complete ? null : l.cursor;
  } while (cursor);
  return out;
}

// cópia pronta da lista de todos ('cache:all'): o GET /all lê só ela (1 leitura em vez de listar o banco a cada abertura do mapa).
// Cada publicação troca só o registro da pessoa na cópia; a cada 15 min a cópia é refeita do zero para corrigir qualquer corrida perdida.
const SNAP = 'cache:all', SNAPMAX = 15 * 60e3;
async function refazSnap(env) {
  const L = await todos(env), txt = JSON.stringify(L);
  await env.BR.put(SNAP, txt, { metadata: { at: Date.now() } });
  return txt;
}
async function trocaNoSnap(env, id, reg) {
  const { value, metadata } = await env.BR.getWithMetadata(SNAP);
  if (!value) return refazSnap(env);
  let L; try { L = JSON.parse(value); } catch (e) { return refazSnap(env); }
  L = L.filter((u) => u && u.id !== id); if (reg) L.push(reg);
  await env.BR.put(SNAP, JSON.stringify(L), { metadata: { at: (metadata && metadata.at) || Date.now() } });
}

// pontos do ranking por mês (km e treinos de 1 km ou mais), calculados com TODAS as corridas, inclusive as "só amigos":
// o ranking é igual para todo mundo; só os detalhes da corrida ficam escondidos de quem não é amigo
function rkDe(runs) {
  const R = {};
  for (const r of runs || []) {
    if (!r || !r.date) continue;
    const m = String(r.date).slice(0, 7), o = R[m] || (R[m] = { km: 0, tr: 0 });
    o.km += (r.dist || 0) / 1000; if ((r.dist || 0) >= 1000) o.tr++;
  }
  for (const m in R) R[m].km = Math.round(R[m].km * 1000) / 1000;
  return R;
}
// tira o que é "só amigos" de quem não é amigo do dono (o dono vê o próprio)
async function visivelPara(env, txt, viewer) {
  if (!txt.includes('"v":"a"')) return txt;
  const L = JSON.parse(txt);
  for (const u of L) {
    const tem = (u.runs || []).some((r) => r && r.v === 'a') || (u.terr || []).some((z) => z && z.v === 'a');
    if (!tem) continue;
    const amigo = viewer && (u.id === viewer || ((await lerF(env, u.id)).friends || []).includes(viewer));
    if (!amigo) { u.rk = rkDe(u.runs); u.runs = (u.runs || []).filter((r) => r.v !== 'a'); u.terr = (u.terr || []).filter((z) => z.v !== 'a'); }
  }
  return JSON.stringify(L);
}

// ---------- amigos ----------
// seguir (como no Instagram): 'fol' = quem eu sigo, 'seg' = quem me segue, 'friends' = quem se segue mutuamente (é o "amigo" para o que é "só amigos")
// registros antigos (amizade com pedido) viram seguidores: amigos seguem os dois lados, pedido enviado = eu sigo, pedido recebido = me segue
const vazio = () => ({ friends: [], inc: [], out: [], fol: undefined, seg: [] });
const lerF = async (env, id) => {
  const f = { ...vazio(), ...((await env.BR.get('f:' + id, 'json')) || {}) };
  if (!Array.isArray(f.fol)) { f.fol = [...new Set([...f.friends, ...f.out])]; f.seg = [...new Set([...f.friends, ...f.inc])]; }
  if (!Array.isArray(f.seg)) f.seg = [];
  f.inc = []; f.out = [];
  return f;
};
const gravaF = (env, id, f) => env.BR.put('f:' + id, JSON.stringify(f));
const sem = (l, x) => l.filter((y) => y !== x);
const com = (l, x) => (l.includes(x) ? l : [...l, x]);

const MAXSEG = 2000;
async function amigos(env, eu, acao, alvo) {
  const me = await lerF(env, eu);
  let aviso = '';
  if (acao !== 'lista') {
    if (!/^i\d{1,12}$/.test(alvo || '') || alvo === eu) return { erro: 'ID inválido' };
    if ((acao === 'seguir' || acao === 'pedir' || acao === 'aceitar') && ((await lerBl(env, alvo)).includes(eu) || (await lerBl(env, eu)).includes(alvo))) return { erro: 'não foi possível seguir essa pessoa' };
    const ou = await lerF(env, alvo);
    if (acao === 'seguir' || acao === 'pedir' || acao === 'aceitar') {
      if (me.fol.includes(alvo)) aviso = 'ja';
      else {
        if (me.fol.length >= MAXSEG) return { erro: 'limite de pessoas seguidas' };
        me.fol = com(me.fol, alvo); ou.seg = com(ou.seg, eu); aviso = 'seguindo';
      }
      if (ou.fol.includes(eu)) { me.friends = com(me.friends, alvo); ou.friends = com(ou.friends, eu); if (aviso === 'seguindo') aviso = 'amigos'; }
    } else if (acao === 'deixar' || acao === 'remover') {
      if (acao === 'remover') { me.seg = sem(me.seg, alvo); ou.fol = sem(ou.fol, eu); } // remover seguidor: a outra pessoa deixa de me seguir
      else { me.fol = sem(me.fol, alvo); ou.seg = sem(ou.seg, eu); }
      me.friends = sem(me.friends, alvo); ou.friends = sem(ou.friends, eu);
    } else if (acao !== 'recusar') return { erro: 'ação inválida' };
    await Promise.all([gravaF(env, eu, me), gravaF(env, alvo, ou)]);
  }
  // nome e foto de quem já publicou, para o app mostrar as listas
  const pessoas = {};
  for (const id of [...new Set([...me.fol, ...me.seg, ...me.friends])].slice(0, 300)) {
    const r = await env.BR.get('a:' + id, 'json');
    if (r) pessoas[id] = { name: r.name, pic: r.pic };
  }
  return { friends: me.friends, fol: me.fol, seg: me.seg, inc: [], out: [], pessoas, aviso, conhecido: acao === 'seguir' || acao === 'pedir' ? !!(await env.BR.get('a:' + alvo)) : undefined };
}

// detalhes de uma corrida para os amigos abrirem a ficha (ritmo, FC, elevação, cadência, parciais): ficam à parte, fora do resumo que todos baixam
const numsX = (a, n) => (Array.isArray(a) ? a.slice(0, n).map((v) => (v === null || v === '' || !Number.isFinite(+v) ? null : Math.round(+v * 10) / 10)) : []);
const nX = (v, max) => (Number.isFinite(+v) && v !== null && +v >= 0 && +v <= max ? Math.round(+v * 10) / 10 : undefined);
function limpaX(x) {
  if (!x || typeof x !== 'object') return null;
  const ch = x.ch && typeof x.ch === 'object' ? x.ch : null;
  const o = { hr: nX(x.hr, 260), hm: nX(x.hm, 260), mx: nX(x.mx, 260), el: nX(x.el, 20000), cd: nX(x.cd, 300), dc: Number.isFinite(+x.dc) && x.dc !== null && Math.abs(+x.dc) <= 30 ? +x.dc : undefined };
  if (Array.isArray(x.sp)) o.sp = x.sp.slice(0, 120).filter((s) => s && Number.isFinite(+s.t) && Number.isFinite(+s.km)).map((s) => ({ km: Math.round(+s.km * 100) / 100, t: Math.round(+s.t), hr: nX(s.hr, 260) ?? null, el: Number.isFinite(+s.el) && s.el !== null ? Math.round(+s.el) : null, part: nX(s.part, 2000) }));
  if (ch && Array.isArray(ch.p) && ch.p.length >= 4) o.ch = { p: numsX(ch.p, 200), h: numsX(ch.h, 200), t: numsX(ch.t, 200), a: numsX(ch.a, 200), c: numsX(ch.c, 200) };
  return o;
}

// perfil público: bio, link, selos e capa (tudo curto e validado). Usado ao publicar e ao mostrar o perfil de outra pessoa (ficha do admin)
function perfilLimpo(b) {
      const pr = b && typeof b === 'object' ? b : {};
      const limpa = (x, n) => String(x || '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
      const perfil = {
        // fd:0 = a pessoa não quer aparecer no Feed de quem não a segue
        fd: pr.fd === 0 ? 0 : undefined,
        bio: limpa(pr.bio, 160),
        // objetivo do plano (ex.: Meia maratona), mostrado no perfil
        obj: limpa(pr.obj, 40) || undefined,
        // cidade e estado (ex.: Uberlândia, Minas Gerais), mostrados no perfil
        loc: limpa(pr.loc, 60) || undefined,
        link: /^https?:\/\/[^\s<>"']{3,118}$/i.test(String(pr.link || '')) ? String(pr.link) : '',
        capaImg: /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(String(pr.capaImg || '')) && String(pr.capaImg).length <= 60000 ? String(pr.capaImg) : '',
        capa: /^[a-z0-9]{2,12}$/.test(String(pr.capa || '')) ? String(pr.capa) : '',
        seg: Number.isFinite(+pr.seg) && +pr.seg >= 0 && +pr.seg <= 99999 ? Math.round(+pr.seg) : undefined,
        sgd: Number.isFinite(+pr.sgd) && +pr.sgd >= 0 && +pr.sgd <= 99999 ? Math.round(+pr.sgd) : undefined,
        // medalhas guardadas pela pessoa: até 12, texto curto e foto pequena (tudo validado)
        meds: (Array.isArray(pr.meds) ? pr.meds : []).slice(0, 12).map((m) => {
          if (!m || typeof m !== 'object') return null;
          const n = limpa(m.n, 60);
          if (!n) return null;
          const k = Number.isFinite(+m.k) && +m.k > 0 && +m.k < 1e6 ? Math.round(+m.k) : undefined;
          const t = Number.isFinite(+m.t) && +m.t > 0 && +m.t <= 864000 ? Math.round(+m.t) : undefined;
          const img = /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(String(m.img || '')) && String(m.img).length <= 23000 ? String(m.img) : undefined;
          // formato da medalha: 'c' redonda, 'r' quadrada ou um contorno (até 90 pontos em milésimos da imagem)
          const s = m.s === 'r' ? 'r' : Array.isArray(m.s) && m.s.length >= 6 && m.s.length <= 180 && m.s.length % 2 === 0 && m.s.every((v) => Number.isFinite(+v)) ? m.s.map((v) => Math.max(0, Math.min(1000, Math.round(+v)))) : 'c';
          const rr = (Array.isArray(m.r) ? m.r : []).slice(0, 5).map((l) => (l && /^(na|ci|co|ou)$/.test(String(l.s)) && typeof l.p === 'string' && l.p.length >= 4 && l.p.length <= 3200 && /^[?-~]+$/.test(l.p) ? { s: String(l.s), p: l.p } : null)).filter(Boolean);
          const et = (Array.isArray(m.et) ? m.et : []).slice(0, 7).map((e) => (Array.isArray(e) && /^(na|ci|co|ou|tz)$/.test(String(e[0])) && Number.isFinite(+e[1]) && +e[1] >= 0 && +e[1] <= 864000 ? [String(e[0]), Math.round(+e[1]), Number.isFinite(+e[2]) && +e[2] >= 0 && +e[2] <= 1e6 ? Math.round(+e[2]) : 0] : null)).filter(Boolean);
          const ph = (Array.isArray(m.ph) ? m.ph : []).slice(0, 3).filter((x) => /^f:[a-z0-9]{4,16}$/.test(String(x)) || (/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(String(x)) && String(x).length <= 14000)).map(String); // 'f:<id>' = foto grande guardada em /foto (23/12/2026)
          return {
            r: rr.length ? rr : undefined, et: et.length > 1 ? et : undefined, ph: ph.length ? ph : undefined,
            u: MP_ID.test(String(m.u || '')) ? String(m.u) : undefined,
            id: /^[a-z0-9]{3,16}$/i.test(String(m.id || '')) ? String(m.id) : undefined, n,
            d: /^\d{4}-\d{2}-\d{2}$/.test(String(m.d || '')) ? String(m.d) : '', k, t, l: limpa(m.l, 40), o: limpa(m.o, 140),
            sp: /^(co|tl|tr|du|ci|na|ou)$/.test(String(m.sp || '')) ? String(m.sp) : undefined, v: m.v === 'p' ? 'p' : 'l', e: /^(ouro|prata|bronze|final)$/.test(String(m.e || '')) ? String(m.e) : undefined, img, s: img ? s : undefined,
            c: /^#[0-9a-f]{6}$/i.test(String(m.c || '')) || m.c === 'n' ? String(m.c) : undefined,
          };
        }).filter(Boolean),
      };
      return perfil;
}

// ---------- leitura de atividade "só amigos" ----------
// as leituras por GET aceitam credencial opcional nos cabeçalhos; sem ela (ou sem amizade), atividade "só amigos" fica escondida
// leitura sem login: nada de dados de pessoas (segurança, 22/12/2026). Devolve o atleta conferido ou a resposta de recusa.
async function exigeLogin(req) {
  const tem = req.headers.get('X-Atleta');
  const eu = await quemLe(req);
  if (eu) return [eu, null];
  return [null, json(req, { erro: tem ? 'chave não confere com o atleta' : 'entre no StepOn para ver' }, tem ? 403 : 401, { 'Cache-Control': 'no-store' })];
}
async function quemLe(req) {
  const a = req.headers.get('X-Atleta') || '', k = req.headers.get('X-Chave') || '', t = req.headers.get('X-Token') || '';
  if (!/^i\d{1,12}$/.test(a) || (!k && !t)) return null;
  return (await confere(a, k || undefined, t || undefined)) ? a : null;
}
async function restritaPara(env, dono, act, viewer, cache) {
  if (viewer === dono) return false;
  // medalha: act = 'med-<id>'; só passa se a medalha está publicada no perfil do dono e não é "só eu"
  if (String(act).startsWith('med-')) {
    try { const u0 = await env.BR.get('a:' + dono, 'json'), id0 = String(act).slice(4); return !((u0 && u0.perfil && u0.perfil.meds) || []).some((m) => m && m.id === id0 && m.v !== 'x'); } catch (e) { return true; }
  }
  if (!cache.has(dono)) {
    let u = null, falhou = false;
    try { u = await env.BR.get('a:' + dono, 'json'); } catch (e) { falhou = true; }
    const R = ((u && u.runs) || []).filter((r) => r && r.id != null);
    const pub = new Set(R.filter((r) => r.v !== 'a').map((r) => String(r.id))), amg = new Set(R.filter((r) => r.v === 'a').map((r) => String(r.id)));
    let amigo = false;
    if (!falhou && amg.size && viewer) { try { amigo = ((await lerF(env, dono)).friends || []).includes(viewer); } catch (e) { falhou = true; } }
    cache.set(dono, { pub, amg, amigo, falhou });
  }
  // nega por padrão: só passa o que está publicado como aberto, ou "só amigos" para amigo. Atividade desconhecida ("só eu", antiga demais) ou erro de leitura ficam fechadas
  const c = cache.get(dono);
  if (c.falhou) return true;
  if (c.pub.has(String(act))) return false;
  if (c.amg.has(String(act))) return !c.amigo;
  return true;
}

// ---------- curtidas e comentários ----------
// cada atividade tem a chave 's:<dono>:<atividade>' com { l: [ids que curtiram], m: [comentários] }
const CHAVE = /^i\d{1,12}:[A-Za-z0-9_-]{1,40}$/;
const MAXCOM = 200, MAXTXT = 280;
async function social(env, a, b) {
  const k = String(b.dono || '') + ':' + String(b.act || '');
  if (!CHAVE.test(k)) return { erro: 'atividade inválida' };
  const s = (await env.BR.get('s:' + k, 'json')) || { l: [], m: [] };
  const eu = b.athlete, dono = String(b.dono);
  // curtir e comentar na atividade de outra pessoa: a pessoa precisa existir, não pode ter bloqueado (nem ser bloqueada) e atividade "só amigos" exige amizade
  let oculto = false; // quem não pode ver a atividade ainda pode desfazer o que fez, mas não recebe curtidas nem comentários de volta
  if (eu !== dono) {
    const retirar = ['descurtir', 'descurtirc', 'apagar'].includes(b.acao);
    const nega = !(await env.BR.get('a:' + dono)) || (await lerBl(env, dono)).includes(eu) || (await lerBl(env, eu)).includes(dono) || (await restritaPara(env, dono, String(b.act), eu, new Map()));
    if (nega) { if (!retirar) return { erro: 'não permitido' }; oculto = true; }
  }
  if (b.acao === 'curtir') s.l = com(s.l, eu);
  else if (b.acao === 'descurtir') s.l = sem(s.l, eu);
  else if (b.acao === 'comentar') {
    const txt = String(b.txt || '').replace(/\s+/g, ' ').trim().slice(0, MAXTXT);
    if (!txt) return { erro: 'comentário vazio' };
    if (s.m.length >= MAXCOM || s.m.filter((x) => x.id === eu).length >= 30) return { erro: 'limite de comentários' };
    let pai = null; // resposta: guarda sempre o comentário principal (respostas de respostas ficam no mesmo fio)
    if (b.p) { const c0 = s.m.find((x) => x.i === b.p); if (c0) pai = c0.p || c0.i; }
    const novo = { i: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), id: eu, name: a.name || eu, t: Date.now(), txt };
    if (pai) novo.p = pai;
    s.m.push(novo);
  } else if (b.acao === 'curtirc' || b.acao === 'descurtirc') { // curtida em um comentário
    const c = s.m.find((x) => x.i === b.cid);
    if (!c) return { erro: 'comentário não encontrado' };
    c.l = b.acao === 'curtirc' ? com(c.l || [], eu) : sem(c.l || [], eu);
    if (!c.l.length) delete c.l;
  } else if (b.acao === 'apagar') { // quem escreveu ou o dono da atividade
    const alvo = s.m.find((c) => c.i === b.cid);
    if (alvo && (alvo.id === eu || b.dono === eu)) s.m = s.m.filter((c) => c.i !== b.cid && c.p !== b.cid); // apagar um comentário leva as respostas dele
  } else return { erro: 'ação inválida' };
  if (!s.l.length && !s.m.length) await env.BR.delete('s:' + k);
  else await env.BR.put('s:' + k, JSON.stringify(s));
  return { ok: true, k, s: oculto ? { l: [], m: [] } : s };
}

// ---------- fotos dos treinos ----------
// a foto fica em 'p:<dono>:<atividade>:<foto>' (JPEG) e a lista do atleta em 'g:<dono>'
const ACT = /^[A-Za-z0-9_-]{1,40}$/, PID = /^[a-z0-9]{4,16}$/, MAXFOTOS = 300, MAXIMG = 900_000;
async function fotos(env, eu, b) {
  const lista = (await env.BR.get('g:' + eu, 'json')) || [];
  if (b.acao === 'apagar') {
    const f = lista.find((x) => x.p === b.pid);
    if (!f) return { erro: 'foto não encontrada' };
    await env.BR.delete('p:' + eu + ':' + f.a + ':' + f.p);
    const nova = lista.filter((x) => x.p !== b.pid);
    await env.BR.put('g:' + eu, JSON.stringify(nova));
    return { ok: true, lista: nova };
  }
  if (!ACT.test(b.act || '')) return { erro: 'atividade inválida' };
  const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(b.img || ''));
  if (!m || m[1].length > MAXIMG) return { erro: 'imagem inválida ou grande demais' };
  if (lista.length >= MAXFOTOS) return { erro: 'limite de fotos' };
  const bin = Uint8Array.from(atob(m[1]), (c) => c.charCodeAt(0));
  const pid = [...crypto.getRandomValues(new Uint8Array(12))].map((x) => (x % 36).toString(36)).join('');
  await env.BR.put('p:' + eu + ':' + b.act + ':' + pid, bin);
  lista.push({ a: b.act, p: pid, t: Date.now() });
  await env.BR.put('g:' + eu, JSON.stringify(lista));
  return { ok: true, lista };
}

// ---------- corrida em grupo: o dono marca os amigos que correram junto ----------
// 'mo:<dono>:<atividade>' = { amigos: [...] } ; 'm:<amigo>' = lista das corridas em que ele foi marcado
const ATV = /^[A-Za-z0-9_-]{1,40}$/, MAXMARC = 100;
const resumoOk = (r) => {
  if (!r || typeof r !== 'object') return null;
  const num = (x, max) => (Number.isFinite(+x) && +x >= 0 && +x <= max ? Math.round(+x) : 0);
  const pts = (L, n) => (Array.isArray(L) ? L.slice(0, n).filter((q) => Array.isArray(q) && Math.abs(q[0]) <= 90 && Math.abs(q[1]) <= 180).map((q) => [Math.round(q[0] * 1e5) / 1e5, Math.round(q[1] * 1e5) / 1e5]) : []);
  return {
    date: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(String(r.date || '')) ? String(r.date).slice(0, 16) : '',
    name: String(r.name || 'Corrida').slice(0, 60), dev: String(r.dev || '').slice(0, 40),
    dist: num(r.dist, 300000), mov: num(r.mov, 86400), elev: num(r.elev, 9000),
    map: pts(r.map, 120), terr: (Array.isArray(r.terr) ? r.terr : []).slice(0, 8).map((p) => pts(p, 150)).filter((p) => p.length >= 3),
  };
};
async function marcar(env, a, b) {
  if (!ATV.test(String(b.act || ''))) return { erro: 'atividade inválida' };
  const dono = b.athlete, k = 'mo:' + dono + ':' + b.act, f = await lerF(env, dono);
  const novos = [...new Set((Array.isArray(b.amigos) ? b.amigos : []).filter((id) => f.friends.includes(id)))].slice(0, 10);
  const res = resumoOk(b.resumo);
  if (novos.length && (!res || !res.date)) return { erro: 'resumo da corrida inválido' };
  const antes = ((await env.BR.get(k, 'json')) || {}).amigos || [];
  for (const id of new Set([...antes, ...novos])) {
    const L = ((await env.BR.get('m:' + id, 'json')) || []).filter((e) => !(e.de === dono && e.act === b.act));
    if (novos.includes(id)) L.unshift({ de: dono, nome: a.name || dono, act: b.act, ...res, em: Date.now() });
    await env.BR.put('m:' + id, JSON.stringify(L.slice(0, MAXMARC)));
  }
  if (novos.length) await env.BR.put(k, JSON.stringify({ amigos: novos })); else await env.BR.delete(k);
  return { ok: true, amigos: novos };
}

// ---------- eventos (corridas online): inscritos, resultados, classificação ----------
// 'ev:<evento>' = { ins: { <atleta>: { n, t } }, res: { <atleta>: { n, t(s), act, ini(ms), st, m, at } }, desc: { <atleta>: { at, m } }, enc: { at, rank } }
// st = 'ok' (vale), 'rev' (suspeito: aparece com aviso e o administrador decide) ou 'desc' (desclassificado pelo app). Só os eventos listados aqui existem.
const EVENTOS_OK = ['stepon1'], MAXINS = 5000;
const EV_JANELA = { stepon1: { ini: Date.parse('2026-11-29T00:00:00-03:00'), fim: Date.parse('2026-11-29T23:59:59-03:00'), dist: 5000 } };
async function atividadeIntervals(athlete, key, token, act) {
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(act) || !(key || token)) return null;
  const ctl = new AbortController(), tm = setTimeout(() => ctl.abort(), 9000);
  try {
    const r = await fetch('https://intervals.icu/api/v1/activity/' + act, { headers: { Authorization: token ? 'Bearer ' + token : 'Basic ' + btoa('API_KEY:' + key) }, signal: ctl.signal });
    if (!r.ok) return null;
    const x = await r.json();
    return x && (x.icu_athlete_id === athlete || x.athlete_id === athlete) ? x : null;
  } catch (e) { return null; } finally { clearTimeout(tm); }
}
// ---------- conferência no Intervals (22/12/2026): o placar só aceita o que existe lá ----------
// O Intervals é a fonte da verdade: distância, tempo, data e subida vêm dele. Corrida que não existe lá (ou que não é a pé) não entra.
const ICU_CAMPOS = 'id,start_date_local,type,distance,icu_distance,moving_time,total_elevation_gain,source,trainer';
async function atividadesIcu(athlete, key, token, oldest, newest, campos) {
  const ctl = new AbortController(), tm = setTimeout(() => ctl.abort(), 12000);
  try {
    const u = 'https://intervals.icu/api/v1/athlete/' + athlete + '/activities?oldest=' + oldest + '&newest=' + newest + '&fields=' + (campos || ICU_CAMPOS);
    const r = await fetch(u, { headers: { Authorization: token ? 'Bearer ' + token : 'Basic ' + btoa('API_KEY:' + key) }, signal: ctl.signal });
    if (!r.ok) return null;
    const L = await r.json();
    return Array.isArray(L) ? L : null;
  } catch (e) { return null; } finally { clearTimeout(tm); }
}
const aPe = (t) => /Run|Walk|Hike/.test(String(t || ''));
const distIcu = (x) => Math.round(+(x.distance != null ? x.distance : x.icu_distance) || 0);
const geoM = (p, q) => Math.hypot((p[0] - q[0]) * 111320, (p[1] - q[1]) * 111320 * Math.cos(p[0] * Math.PI / 180));
const compM = (L, mg) => { const G = new Set(mg || []); let d = 0; for (let i = 1; i < L.length; i++) if (!G.has(i)) d += geoM(L[i - 1], L[i]); return d; }; // mg: onde começa cada trecho (a zona de privacidade cortou o trajeto)
const areaM2 = (L) => { const k = 111320 * Math.cos(L[0][0] * Math.PI / 180); let s = 0; for (let i = 0; i < L.length; i++) { const a = L[i], b = L[(i + 1) % L.length]; s += (a[1] * k) * (b[0] * 111320) - (b[1] * k) * (a[0] * 111320); } return Math.abs(s) / 2; };
// limite do XP: tudo o que a pessoa correu no Intervals (1 ponto por km e 3 por treino de 1 km ou mais) + bônus de temporada (até 30 por mês desde 11/2026) + folga para as corridas marcadas à mão no app
async function tetoXp(env, athlete, key, token) {
  const k = 'xpb:' + athlete, c = await env.BR.get(k, 'json');
  if (c && Date.now() - c.t < 864e5) return c.v;
  const L = await atividadesIcu(athlete, key, token, '2000-01-01', new Date(Date.now() + 2 * 864e5).toISOString().slice(0, 10), 'id,type,distance,icu_distance');
  if (!L) return c ? c.v : null;
  const run = L.filter((x) => aPe(x.type)), km = run.reduce((t, x) => t + distIcu(x), 0) / 1000, n = run.filter((x) => distIcu(x) >= 1000).length;
  const meses = Math.max(1, (new Date().getFullYear() - 2026) * 12 + new Date().getMonth() - 9);
  const v = Math.round((km + 3 * n) * 1.15 + 30 * meses + 50);
  await env.BR.put(k, JSON.stringify({ t: Date.now(), v }));
  return v;
}
// tempo do trecho mais rápido de 'alvo' metros dentro da atividade (pela gravação de tempo e distância do Intervals)
async function melhorTrechoIcu(key, token, act, alvo) {
  const ctl = new AbortController(), tm = setTimeout(() => ctl.abort(), 12000);
  try {
    const r = await fetch('https://intervals.icu/api/v1/activity/' + act + '/streams?types=time,distance', { headers: { Authorization: token ? 'Bearer ' + token : 'Basic ' + btoa('API_KEY:' + key) }, signal: ctl.signal });
    if (!r.ok) return null;
    const S = await r.json(), T = (S.find((x) => x.type === 'time') || {}).data, D = (S.find((x) => x.type === 'distance') || {}).data;
    if (!Array.isArray(T) || !Array.isArray(D) || T.length !== D.length || !(D[D.length - 1] >= alvo)) return null;
    let best = Infinity, j = 0;
    for (let i = 0; i < D.length; i++) { while (j < D.length && D[j] - D[i] < alvo) j++; if (j >= D.length) break; best = Math.min(best, T[j] - T[i]); }
    return Number.isFinite(best) ? Math.round(best) : null;
  } catch (e) { return null; } finally { clearTimeout(tm); }
}
async function evento(env, a, b) {
  const ev = String(b.ev || '');
  if (!EVENTOS_OK.includes(ev)) return { erro: 'evento inválido' };
  const k = 'ev:' + ev, d = (await env.BR.get(k, 'json')) || { ins: {} };
  d.res = d.res || {}; d.desc = d.desc || {}; d.perd = d.perd || {};
  const admin = b.athlete === ADMIN_MED;
  if (b.acao === 'participar') {
    if (d.enc) return { erro: 'evento encerrado' };
    if (!d.ins[b.athlete] && Object.keys(d.ins).length >= MAXINS) return { erro: 'evento lotado' };
    d.ins[b.athlete] = { n: String(a.name || b.athlete).slice(0, 60), t: (d.ins[b.athlete] || {}).t || Date.now() };
  } else if (b.acao === 'sair') {
    if (d.enc) return { erro: 'evento encerrado' };
    delete d.ins[b.athlete]; delete d.res[b.athlete];
  } else if (b.acao === 'resultado') {
    // o app confere a corrida (horário, a pé, GPS, histórico) e manda o resultado; aqui só se checa o que dá para checar sem o GPS
    if (d.enc) return { erro: 'evento encerrado' };
    if (!d.ins[b.athlete]) return { erro: 'você não está inscrito' };
    const J = EV_JANELA[ev], ini = Math.round(+b.ini), mov = Math.round(+b.mov);
    let t = Math.round(+b.t), st = ['ok', 'rev', 'desc'].includes(b.st) ? b.st : 'ok';
    if (d.perd[b.athlete] && st === 'desc') st = 'rev'; // o administrador já perdoou: continua valendo, só marcado em revisão
    if (!(t >= 720 && t <= 7200)) return { erro: 'tempo fora do possível' }; // 5 km em menos de 12 min ou mais de 2 h não é prova válida
    if (!(ini >= J.ini && ini + mov * 1000 <= J.fim + 5 * 60e3)) return { erro: 'atividade fora do horário do evento' };
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(String(b.act || ''))) return { erro: 'atividade inválida' };
    // a atividade tem que ser do atleta, no horário e com distância de prova; o tempo não pode ser bem melhor que o ritmo médio dela
    const ia = await atividadeIntervals(b.athlete, b.key, b.token, String(b.act));
    if (!ia) return { erro: 'não consegui conferir a atividade no Intervals' };
    const iniI = Date.parse(String(ia.start_date_local || '') + '-03:00'), mvI = +ia.moving_time, dI = +ia.distance;
    if (!(dI >= J.dist * 0.98 && mvI > 0)) return { erro: 'atividade curta demais para o evento' };
    if (!(Math.abs(iniI - ini) <= 10 * 60e3)) return { erro: 'horário não bate com a atividade' };
    if (!(t >= (mvI * J.dist / dI) * 0.8)) return { erro: 'tempo melhor que o possível para essa atividade' };
    // 22/12/2026: o servidor confere sozinho (antes confiava no resultado do app): tem que ser corrida a pé com GPS, não lançada à mão,
    // e o tempo que vale é o dos 5 km mais rápidos calculado aqui pela gravação do Intervals
    if (ia.source === 'MANUAL' || !/Run/.test(String(ia.type || ''))) return { erro: 'só vale corrida a pé gravada pelo relógio ou pelo celular' };
    const semGps = !(Array.isArray(ia.stream_types) && ia.stream_types.includes('latlng')) || ia.trainer === true;
    const tS = await melhorTrechoIcu(b.key, b.token, String(b.act), J.dist);
    if (tS) t = tS; else if (st === 'ok') st = 'rev'; // sem a gravação para conferir: fica em revisão do administrador
    if (semGps || t < 720) st = 'desc'; // sem GPS, esteira, ou 5 km em menos de 12 min (veículo)
    if (d.perd[b.athlete] && st === 'desc') st = 'rev';
    const ant = d.res[b.athlete];
    if (ant && ant.st !== 'desc' && st !== 'desc' && ant.t <= t && ant.act !== b.act) return { ok: true, ...evLista(d, b.athlete) }; // vale a mais rápida
    d.res[b.athlete] = { n: String(a.name || b.athlete).slice(0, 60), t, act: String(b.act), ini, st, m: String(b.m || '').slice(0, 160), at: Date.now() };
  } else if (b.acao === 'encerrar') {
    if (!admin) return { erro: 'só o administrador' };
    if (d.enc) return { erro: 'evento já encerrado' };
    d.enc = { at: Date.now(), por: b.athlete, rank: evRank(d) };
  } else if (b.acao === 'reabrir') {
    if (!admin) return { erro: 'só o administrador' };
    delete d.enc;
  } else if (b.acao === 'desclassificar' || b.acao === 'perdoar') {
    if (!admin) return { erro: 'só o administrador' };
    const alvo = String(b.alvo || '');
    if (!d.ins[alvo]) return { erro: 'pessoa não inscrita' };
    if (b.acao === 'desclassificar') { d.desc[alvo] = { at: Date.now(), m: String(b.m || 'Desclassificado pelo administrador').slice(0, 160) }; delete d.perd[alvo]; }
    else { delete d.desc[alvo]; d.perd[alvo] = 1; if (d.res[alvo] && d.res[alvo].st === 'desc') d.res[alvo].st = 'ok'; }
    if (d.enc) d.enc.rank = evRank(d);
  } else return { erro: 'ação inválida' };
  await env.BR.put(k, JSON.stringify(d));
  return { ok: true, ...evLista(d, b.athlete) };
}
// classificação: só quem tem resultado que vale e não foi desclassificado; menor tempo primeiro (empate: quem correu primeiro)
function evRank(d) {
  return Object.entries(d.res || {}).filter(([id, r]) => r.st !== 'desc' && !(d.desc || {})[id])
    .sort((x, y) => x[1].t - y[1].t || x[1].ini - y[1].ini)
    .map(([id, r], i) => ({ id, name: r.n, t: r.t, st: r.st, m: r.m, act: r.act, pos: i + 1 }));
}
const evLista = (d) => {
  const dq = Object.entries(d.res || {}).filter(([id, r]) => r.st === 'desc' || (d.desc || {})[id]).map(([id, r]) => ({ id, name: r.n, m: ((d.desc || {})[id] || {}).m || r.m || '' }));
  for (const id of Object.keys(d.desc || {})) if (!dq.some((x) => x.id === id)) dq.push({ id, name: (d.ins[id] || {}).n || id, m: d.desc[id].m });
  return {
    n: Object.keys(d.ins).length,
    ins: Object.entries(d.ins).sort((x, y) => x[1].t - y[1].t).slice(0, 300).map(([id, v]) => ({ id, name: v.n })),
    rank: d.enc ? d.enc.rank : evRank(d), enc: d.enc ? { at: d.enc.at } : null, dq,
  };
};


// ---------- data da primeira entrada (selo "Pioneiro StepOn") e conta excluída ----------
// 'pio:<id>' = { t, fonte }: quando a pessoa apareceu pela 1ª vez ('servidor' = registrado na hora; 'estimada' = reconstruída para quem já usava).
async function marcaEntrada(env, id, nome) {
  try {
    const p = await env.BR.get('pio:' + id, 'json'), n = typeof nome === 'string' ? nome.slice(0, 60) : '';
    if (!p) await env.BR.put('pio:' + id, JSON.stringify({ t: Date.now(), fonte: 'servidor', nome: n || undefined }));
    else if (n && p.nome !== n) await env.BR.put('pio:' + id, JSON.stringify({ ...p, nome: n }));
  } catch (e) {}
}
// 'del:<id>' = conta excluída: um app que ficou aberto em outro aparelho NÃO recria o perfil nem o backup; só um login novo (novo: true) libera de novo.
// devolve true quando a requisição deve ser recusada
async function contaExcluida(env, id, liberar) {
  const d = await env.BR.get('del:' + id);
  if (!d) return false;
  if (liberar) { await env.BR.delete('del:' + id); return false; }
  return true;
}
async function pioneiros(env) {
  const out = []; let cur;
  do { const l = await env.BR.list({ prefix: 'pio:', cursor: cur });
    for (const k of l.keys) { const id = k.name.slice(4), v = await env.BR.get(k.name, 'json'), a = await env.BR.get('a:' + id, 'json'); out.push({ id, name: (a && a.name) || id, t: v && v.t, fonte: v && v.fonte }); }
    cur = l.list_complete ? null : l.cursor; } while (cur);
  return { ok: true, n: out.length, pioneiros: out.sort((x, y) => x.t - y.t) };
}

// ---------- bloquear, denunciar e excluir a conta (exigências das lojas de aplicativos) ----------
async function lerBl(env, id) { return (await env.BR.get('bl:' + id, 'json')) || []; }
async function bloquear(env, eu, acao, alvo) {
  if (acao === 'lista') return { ok: true, bloqueados: await lerBl(env, eu) };
  if (!/^i\d{1,12}$/.test(alvo || '') || alvo === eu) return { erro: 'ID inválido' };
  let L = await lerBl(env, eu);
  if (acao === 'bloquear') {
    L = com(L, alvo).slice(-300);
    // os dois deixam de se seguir
    for (const [a, c] of [[eu, alvo], [alvo, eu]]) {
      const f = await lerF(env, a);
      for (const k of ['friends', 'fol', 'seg', 'inc', 'out']) if (Array.isArray(f[k])) f[k] = f[k].filter((x) => x !== c);
      await gravaF(env, a, f);
    }
  } else if (acao === 'desbloquear') L = sem(L, alvo);
  else return { erro: 'ação inválida' };
  await env.BR.put('bl:' + eu, JSON.stringify(L));
  return { ok: true, bloqueados: L };
}
const txtLimpo = (x, n) => String(x || '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const MOTIVOS_DEN = ['ofensivo', 'falso', 'impropria', 'trapaca', 'outro'];
async function denunciar(env, eu, b) {
  if (!['pessoa', 'corrida', 'comentario', 'foto'].includes(b.tipo) || !/^i\d{1,12}$/.test(b.alvo || '') || b.alvo === eu) return { erro: 'denúncia inválida' };
  const dia = new Date().toISOString().slice(0, 10), kr = 'rl:' + eu + ':' + dia, n = +(await env.BR.get(kr)) || 0;
  if (n >= 20) return { erro: 'muitas denúncias hoje; tente amanhã' };
  await env.BR.put(kr, String(n + 1), { expirationTtl: 172800 });
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const r = { id, de: eu, alvo: b.alvo, tipo: b.tipo, ref: String(b.ref || '').slice(0, 60), motivo: MOTIVOS_DEN.includes(b.motivo) ? b.motivo : 'outro', txt: txtLimpo(b.txt, 500), trecho: txtLimpo(b.trecho, 200), at: Date.now(), st: 'nova' };
  await env.BR.put('rep:' + id, JSON.stringify(r), { expirationTtl: 60 * 60 * 24 * 365 });
  const L = (await env.BR.get('repl', 'json')) || [];
  L.push(id);
  await env.BR.put('repl', JSON.stringify(L.slice(-500)));
  return { ok: true };
}
// lista de todo mundo que já usou o StepOn (só o administrador): data da entrada, se está no ranking, última atividade e e-mail da conta
async function usuarios(env) {
  const ids = new Map();
  for (const pre of ['pio:', 'u:', 'prov:intervals:']) { let cur; do { const l = await env.BR.list({ prefix: pre, cursor: cur }); l.keys.forEach((k) => ids.set(k.name.slice(pre.length), {})); cur = l.list_complete ? null : l.cursor; } while (cur); }
  const snap = (await env.BR.get(SNAP, 'json').catch(() => null)) || await todos(env);
  const A = new Map(snap.filter(Boolean).map((u) => [u.id, u]));
  A.forEach((u, id) => { if (!ids.has(id)) ids.set(id, {}); });
  const lista = [...ids.keys()].filter((id) => /^i\d{1,12}$/.test(id)), pequeno = lista.length <= 40;
  const out = await Promise.all(lista.map(async (id) => {
    const a = A.get(id), ob = await env.BR.get('ob:' + id, 'json').catch(() => null), [pio, uid, bk] = await Promise.all([env.BR.get('pio:' + id, 'json'), pequeno ? env.BR.get('prov:intervals:' + id) : null, !a && pequeno ? env.BR.get('u:' + id, 'json') : null]);
    const c = uid ? await env.BR.get('acc:' + uid, 'json') : null, foto = bk && bk.dados && typeof bk.dados.foto === 'string' && bk.dados.foto.length < 45000 ? bk.dados.foto : '';
    return { id, name: (a && a.name) || (pio && pio.nome) || id, t: (pio && pio.t) || null, fonte: pio && pio.fonte, rank: !!a, ob: ob && ob.p || '', at: (a && a.at) || (bk && bk.at) || null,
      corridas: a ? (a.runs || []).length : 0, pic: a && typeof a.pic === 'string' && (a.pic.startsWith('http') || a.pic.startsWith('data:image/jpeg')) ? a.pic : foto, email: c && c.email || '', emailOk: !!(c && c.emailOk) };
  }));
  out.sort((x, y) => (y.t || 0) - (x.t || 0));
  // funil do primeiro uso: quantas pessoas estão (ou pararam) em cada passo do questionário
  const funil = {}; let cur2;
  do { const l = await env.BR.list({ prefix: 'ob:', cursor: cur2 }); const v = await Promise.all(l.keys.slice(0, 400).map((k) => env.BR.get(k.name, 'json'))); v.forEach((o) => { if (o && o.p) funil[o.p] = (funil[o.p] || 0) + 1; }); cur2 = l.list_complete ? null : l.cursor; } while (cur2);
  return { ok: true, n: out.length, noRanking: out.filter((u) => u.rank).length, funil, usuarios: out };
}
// só o administrador: tudo o que o servidor guarda de UMA pessoa, mesmo sem ranking (backup da conta + registro público + conta)
async function usuarioDetalhe(env, id) {
  if (!/^i\d{1,12}$/.test(id || '')) return { erro: 'atleta inválido' };
  const [pio, a, bk, uid, g, f] = await Promise.all([env.BR.get('pio:' + id, 'json'), env.BR.get('a:' + id, 'json'), env.BR.get('u:' + id, 'json'), env.BR.get('prov:intervals:' + id), env.BR.get('g:' + id, 'json'), env.BR.get('f:' + id, 'json')]);
  if (!pio && !a && !bk && !uid) return { erro: 'pessoa não encontrada' };
  const c = uid ? await env.BR.get('acc:' + uid, 'json') : null, d = (bk && bk.dados) || {};
  const perfil = perfilLimpo((a && a.perfil) || d.perfil || {}), pic = (a && a.pic) || (typeof d.foto === 'string' && /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(d.foto) ? d.foto : '');
  const runs = a ? (a.runs || []) : [];
  return { ok: true, id, name: (a && a.name) || (pio && pio.nome) || id, pic, perfil, rank: !!a, t: (pio && pio.t) || null, at: (a && a.at) || null, backupAt: (bk && bk.at) || null,
    corridas: runs.length, dist: runs.reduce((t, r) => t + (r.dist || 0), 0), xp: a ? a.xp : null, email: c && c.email || '', emailOk: !!(c && c.emailOk),
    plano: d.pf || null, fotos: Array.isArray(g) ? g.length : 0, seguidores: f && Array.isArray(f.seg) ? f.seg.length : 0, seguindo: f && Array.isArray(f.fol) ? f.fol.length : 0, amigos: f && Array.isArray(f.friends) ? f.friends.length : 0 };
}
// só o administrador lê e encerra as denúncias
async function denuncias(env, b) {
  const L = (await env.BR.get('repl', 'json')) || [];
  if (b.acao === 'resolver' && /^[a-z0-9]{3,20}$/.test(b.id || '')) {
    const r = await env.BR.get('rep:' + b.id, 'json');
    if (r) { r.st = 'resolvida'; await env.BR.put('rep:' + b.id, JSON.stringify(r), { expirationTtl: 60 * 60 * 24 * 365 }); }
  }
  const out = [];
  for (const id of L.slice(-100).reverse()) { const r = await env.BR.get('rep:' + id, 'json'); if (r) out.push(r); }
  return { ok: true, denuncias: out };
}
// ---------- conta própria do StepOn: ID interno, e-mail e vínculo com o Intervals ----------
// O ID interno (uXXXX) não depende do Intervals: se um dia houver outro provedor ou login por e-mail, ele entra como outro vínculo da mesma conta.
const EMAIL_OK = /^[^@\s]{1,64}@[^@\s]{1,190}\.[^@\s]{2,}$/;
async function contaStepOn(env, athlete, a, acao, b) {
  const kp = 'prov:intervals:' + athlete;
  let uid = await env.BR.get(kp);
  let c = uid ? await env.BR.get('acc:' + uid, 'json') : null;
  if (!c) {
    uid = 'u' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    // e-mail ainda não confirmado não é reservado (22/12/2026): ninguém "toma" o e-mail de outra pessoa nem descobre se ele tem conta.
    // A reserva ('em:') só vai existir quando o e-mail for confirmado por código (verificação pendente: ainda não há envio de e-mail).
    const em = typeof a.email === 'string' && EMAIL_OK.test(a.email.trim()) ? a.email.trim().toLowerCase() : '';
    c = { uid, email: em, emailOk: false, origem: em ? 'intervals' : '', provedores: { intervals: athlete }, criado: Date.now() };
    await env.BR.put('acc:' + uid, JSON.stringify(c));
    await env.BR.put(kp, uid);
  }
  if (acao === 'email') {
    const em = String(b.email || '').trim().toLowerCase();
    if (!EMAIL_OK.test(em)) return { erro: 'e-mail inválido' };
    if (c.email && c.email !== em && !c.emailOk) { const d0 = await env.BR.get('em:' + c.email); if (d0 === c.uid) await env.BR.delete('em:' + c.email); }
    c.email = em; c.emailOk = false; c.origem = 'digitado';
    await env.BR.put('acc:' + c.uid, JSON.stringify(c));
  } else if (acao !== 'ver') return { erro: 'ação inválida' };
  return { ok: true, conta: { uid: c.uid, email: c.email, emailOk: !!c.emailOk, origem: c.origem, provedores: Object.keys(c.provedores || {}), criado: c.criado } };
}
async function excluirConta(env, id) {
  await env.BR.put('del:' + id, String(Date.now())); // marca primeiro: um app aberto em outro aparelho não recria nada enquanto a limpeza roda
  await env.BR.delete('ro:' + id); // rotas planejadas
  // fotos
  const g = (await env.BR.get('g:' + id, 'json')) || [];
  for (const f of g) await env.BR.delete('p:' + id + ':' + f.a + ':' + f.p);
  // quem segue e quem é seguido
  const f = await lerF(env, id);
  const outros = new Set([...(f.friends || []), ...(f.fol || []), ...(f.seg || []), ...(f.inc || []), ...(f.out || [])]);
  for (const o of outros) {
    const fo = await lerF(env, o);
    for (const k of ['friends', 'fol', 'seg', 'inc', 'out']) if (Array.isArray(fo[k])) fo[k] = fo[k].filter((x) => x !== id);
    await gravaF(env, o, fo);
  }
  // curtidas e comentários (em qualquer atividade) e as atividades dele
  let cur;
  do {
    const l = await env.BR.list({ prefix: 's:', cursor: cur });
    for (const k of l.keys) {
      if (k.name.startsWith('s:' + id + ':')) { await env.BR.delete(k.name); continue; }
      const s = await env.BR.get(k.name, 'json');
      if (!s) continue;
      const n0 = (s.l || []).length + (s.m || []).length;
      s.l = (s.l || []).filter((x) => x !== id);
      s.m = (s.m || []).filter((c) => c.id !== id).map((c) => { if (c.l) c.l = c.l.filter((x) => x !== id); return c; });
      if (s.l.length + s.m.length !== n0) { if (!s.l.length && !s.m.length) await env.BR.delete(k.name); else await env.BR.put(k.name, JSON.stringify(s)); }
    }
    cur = l.list_complete ? null : l.cursor;
  } while (cur);
  // inscrições em eventos
  cur = undefined;
  do {
    const l = await env.BR.list({ prefix: 'ev:', cursor: cur });
    for (const k of l.keys) { const d = await env.BR.get(k.name, 'json'); if (!d) continue;
      let mudou = false;
      for (const c of ['ins', 'res', 'desc', 'perd']) if (d[c] && d[c][id]) { delete d[c][id]; mudou = true; }
      if (d.enc && Array.isArray(d.enc.rank)) { const r0 = d.enc.rank.length; d.enc.rank = d.enc.rank.filter((x) => !x || (x.id !== id && x.athlete !== id)); if (d.enc.rank.length !== r0) mudou = true; }
      if (mudou) await env.BR.put(k.name, JSON.stringify(d)); }
    cur = l.list_complete ? null : l.cursor;
  } while (cur);
  // marcações feitas por ele na lista dos amigos ('m:<amigo>' guarda nome e trajeto das corridas)
  cur = undefined;
  do {
    const l = await env.BR.list({ prefix: 'm:', cursor: cur });
    for (const k of l.keys) {
      const L = await env.BR.get(k.name, 'json');
      if (!Array.isArray(L)) continue;
      const N = L.filter((e) => !e || e.de !== id);
      if (N.length !== L.length) { if (N.length) await env.BR.put(k.name, JSON.stringify(N)); else await env.BR.delete(k.name); }
    }
    cur = l.list_complete ? null : l.cursor;
  } while (cur);
  // marcações (corri com) e medalhas pedidas
  cur = undefined;
  do {
    const l = await env.BR.list({ prefix: 'mo:', cursor: cur });
    for (const k of l.keys) {
      if (k.name.startsWith('mo:' + id + ':')) { await env.BR.delete(k.name); continue; }
      const o = await env.BR.get(k.name, 'json');
      if (o && (o.amigos || []).includes(id)) { o.amigos = o.amigos.filter((x) => x !== id); if (o.amigos.length) await env.BR.put(k.name, JSON.stringify(o)); else await env.BR.delete(k.name); }
    }
    cur = l.list_complete ? null : l.cursor;
  } while (cur);
  cur = undefined;
  const meds = [];
  do {
    const l = await env.BR.list({ prefix: 'mp:', cursor: cur });
    for (const k of l.keys) { const p = await env.BR.get(k.name, 'json'); if (p && p.athlete === id) { meds.push(k.name.slice(3)); await env.BR.delete(k.name); await env.BR.delete('mi:' + k.name.slice(3)); } }
    cur = l.list_complete ? null : l.cursor;
  } while (cur);
  if (meds.length) { const L = ((await env.BR.get('mpl', 'json')) || []).filter((x) => !meds.includes(x)); await env.BR.put('mpl', JSON.stringify(L)); }
  // o resto: resumo publicado, detalhes, backup, bloqueios e marcas
  const uidc = await env.BR.get('prov:intervals:' + id);
  if (uidc) { const cc = await env.BR.get('acc:' + uidc, 'json'); if (cc && cc.email) await env.BR.delete('em:' + cc.email); await env.BR.delete('acc:' + uidc); }
  await env.BR.delete('prov:intervals:' + id);
  for (const k of ['a:' + id, 'xr:' + id, 'u:' + id, 'g:' + id, 'm:' + id, 'bl:' + id, 'f:' + id, 'pio:' + id, 'av:' + id + ':p', 'av:' + id + ':c', 'ob:' + id]) await env.BR.delete(k);
  await trocaNoSnap(env, id, null);
  // marca a exclusão: um app ainda aberto em outro aparelho não recria o perfil, o ranking nem o backup (só um login novo libera)
  await env.BR.put('fora:' + id, String(Date.now()));
  await env.BR.put('del:' + id, String(Date.now()));
  return { ok: true };
}

// ---------- medalhas feitas à mão: pedidos, fila do administrador e imagens prontas ----------
// 'mp:<id>' = pedido { athlete, nome, n, d, k, t, l, o, foto, at, st }  ·  'mpl' = lista leve da fila  ·  'mi:<id>' = imagem pronta (data URL)
const ADMIN_MED = 'i504491', MP_ID = /^[a-z0-9]{6,16}$/, MAX_FOTO_PED = 230_000, MAX_IMG_MED = 480_000;
const dataImg = (s, max, tipos) => typeof s === 'string' && s.length <= max && new RegExp('^data:image/(' + tipos + ');base64,[A-Za-z0-9+/=]+$').test(s);
async function medalha(env, a, b) {
  const limpa = (x, n) => String(x || '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
  const admin = b.athlete === ADMIN_MED;
  const lista = async () => (await env.BR.get('mpl', 'json')) || [];
  if (b.acao === 'pedir') {
    if (!dataImg(b.foto, MAX_FOTO_PED, 'jpeg')) return { erro: 'foto inválida ou grande demais' };
    const n = limpa(b.n, 60);
    if (!n) return { erro: 'dê um nome para a medalha' };
    const L = await lista();
    if (L.filter((p) => p.a === b.athlete && p.st === 'pend').length >= 3) return { erro: 'você já tem 3 pedidos em preparo' };
    const id = Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
    const num = (x, lo, hi) => (Number.isFinite(+x) && +x > lo && +x < hi ? Math.round(+x) : undefined);
    const ped = { athlete: b.athlete, sp: /^(co|tl|tr|du|ci|na|ou)$/.test(String(b.sp || '')) ? b.sp : 'co', nome: limpa(a.name || b.athlete, 60), n, d: /^\d{4}-\d{2}-\d{2}$/.test(String(b.d || '')) ? b.d : '', k: num(b.k, 0, 1e6), t: num(b.t, 0, 864000), l: limpa(b.l, 40), o: limpa(b.o, 140), foto: b.foto, at: Date.now(), st: 'pend' };
    await env.BR.put('mp:' + id, JSON.stringify(ped));
    L.push({ id, a: b.athlete, nome: ped.nome, n, at: ped.at, st: 'pend' });
    await env.BR.put('mpl', JSON.stringify(L.slice(-300)));
    return { ok: true, id };
  }
  if (b.acao === 'status') {
    const ids = (Array.isArray(b.ids) ? b.ids : []).filter((i) => MP_ID.test(String(i))).slice(0, 20), st = {};
    for (const i of ids) { const p = await env.BR.get('mp:' + i, 'json'); if (p && p.athlete === b.athlete) st[i] = p.st; }
    return { ok: true, st };
  }
  if (!admin) return { erro: 'somente o administrador' };
  if (b.acao === 'fila') return { ok: true, fila: (await lista()).filter((p) => p.st === 'pend').sort((x, y) => x.at - y.at).slice(0, 100) };
  if (b.acao === 'direto') { // o administrador já tem a imagem pronta: entra na hora, sem fila
    if (!dataImg(b.img, MAX_IMG_MED, 'png|webp')) return { erro: 'imagem inválida ou grande demais' };
    const n = limpa(b.n, 60);
    if (!n) return { erro: 'dê um nome para a medalha' };
    const id = Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
    await env.BR.put('mi:' + id, b.img);
    await env.BR.put('mp:' + id, JSON.stringify({ athlete: b.athlete, nome: limpa(a.name || b.athlete, 60), n, at: Date.now(), st: 'ok' }));
    return { ok: true, id };
  }
  if (!MP_ID.test(String(b.id || ''))) return { erro: 'pedido inválido' };
  const p = await env.BR.get('mp:' + b.id, 'json');
  if (!p) return { erro: 'pedido não encontrado' };
  const grava = async (st) => { p.st = st; delete p.foto; await env.BR.put('mp:' + b.id, JSON.stringify(p)); const L = await lista(); const i = L.findIndex((x) => x.id === b.id); if (i >= 0) { L[i].st = st; await env.BR.put('mpl', JSON.stringify(L)); } };
  if (b.acao === 'ver') return { ok: true, pedido: p };
  if (b.acao === 'entregar') {
    if (!dataImg(b.img, MAX_IMG_MED, 'png|webp')) return { erro: 'imagem inválida ou grande demais' };
    await env.BR.put('mi:' + b.id, b.img);
    await grava('ok');
    return { ok: true };
  }
  if (b.acao === 'recusar') { await grava('rej'); return { ok: true }; }
  return { erro: 'ação inválida' };
}

const H = {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors(req) });
    // conta excluída não escreve nada em nenhuma rota (só um login novo, com novo:true, libera)
    if (req.method === 'POST' && ['/social', '/onb', '/foto', '/marcar', '/medalha', '/evento', '/amigos', '/bloquear', '/denunciar', '/x'].includes(new URL(req.url).pathname)) {
      try {
        const g = await req.clone().json();
        if (g && /^i\d{1,12}$/.test(String(g.athlete || '')) && !g.novo && await env.BR.get('del:' + g.athlete)) return json(req, { erro: 'conta excluída', excluido: true }, 410);
      } catch (e) { /* corpo inválido: a própria rota responde */ }
    }

    // ranking e mapa. Sem login (GET): só o que é de todos. Com login (POST): quem é amigo do dono também vê o que é "só amigos".
    if ((req.method === 'GET' || req.method === 'POST') && url.pathname === '/all') {
      let viewer = null;
      if (req.method === 'GET') { const [eu, nao] = await exigeLogin(req); if (nao) return nao; viewer = eu; }
      if (req.method === 'POST') {
        let b;
        try { b = JSON.parse(await req.text()); } catch (e) { return json(req, { erro: 'json inválido' }, 400); }
        const a = await confere(b.athlete, b.key, b.token);
        if (!a) return json(req, { erro: 'chave não confere com o atleta' }, 403);
        viewer = b.athlete;
      }
      const { value, metadata } = await env.BR.getWithMetadata(SNAP);
      const velho = !value || !metadata || !metadata.at || Date.now() - metadata.at > SNAPMAX;
      let txt = await visivelPara(env, velho ? await refazSnap(env) : value, viewer);
      // sem login (qualquer pessoa na internet): sem o trajeto das corridas (segurança, 22/12/2026). Só quem tem conta conferida vê o mapa de cada corrida.
      return new Response(txt, { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...cors(req) } });
    }

    if ((req.method === 'POST' && url.pathname === '/publish') || (req.method === 'DELETE' && url.pathname === '/me')) {
      const txt = await req.text();
      if (txt.length > LIMITE) return json(req, { erro: 'resumo grande demais' }, 413);
      let b;
      try { b = JSON.parse(txt); } catch (e) { return json(req, { erro: 'json inválido' }, 400); }
      const a = await confere(b.athlete, b.key, b.token);
      if (!a) return json(req, { erro: 'chave não confere com o atleta' }, 403);

      if (req.method === 'DELETE') {
        await env.BR.delete('a:' + b.athlete);
        await env.BR.delete('xr:' + b.athlete); // detalhes das corridas (FC, parciais) não ficam acessíveis depois de fechar o perfil
        await env.BR.put('fora:' + b.athlete, String(Date.now())); // saiu do ranking por vontade própria: nenhum aparelho o recoloca sozinho
        await trocaNoSnap(env, b.athlete, null);
        return json(req, { ok: true });
      }
      if (await contaExcluida(env, b.athlete, b.entrar || b.novo)) return json(req, { ok: false, fora: true, excluido: true });
      await marcaEntrada(env, b.athlete, a && a.name);
      // nr: perfil visível sem disputar o ranking (22/12/2026). Fica marcado como fora do ranking, sem áreas no mapa.
      const nr = b.nr ? 1 : 0;
      // quem saiu do ranking só volta tocando em "Entrar no ranking" (entrar: true)
      if (b.entrar) await env.BR.delete('fora:' + b.athlete);
      else if (nr) await env.BR.put('fora:' + b.athlete, String(Date.now()));
      else if (await env.BR.get('fora:' + b.athlete)) return json(req, { ok: false, fora: true });
      // cada corrida guarda o relógio usado (dev) e a visibilidade: v:'a' = só amigos. (Corrida "só eu" nem chega aqui: o app não envia.)
      const runs = (Array.isArray(b.runs) ? b.runs : []).filter((r) => r && typeof r === 'object' && typeof r.id === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(r.id) && typeof r.date === 'string' && /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2})?)?$/.test(r.date)).slice(0, 200)
        .map((r) => {
          const num = (v, mi, ma) => (Number.isFinite(+v) && v !== null && v !== '' && +v >= mi && +v <= ma ? +v : undefined);
          const best = {};
          if (r.best && typeof r.best === 'object') for (const d of ['1000', '3000', '5000', '10000', '21097.5']) { const t = num(r.best[d], 30, 86400); if (t !== undefined) best[d] = Math.round(t); }
          const map = Array.isArray(r.map) ? r.map.slice(0, 400).filter((q) => Array.isArray(q) && Number.isFinite(+q[0]) && Number.isFinite(+q[1]) && Math.abs(q[0]) <= 90 && Math.abs(q[1]) <= 180).map((q) => [+q[0], +q[1]]) : null;
          return { id: r.id, date: r.date, x: r.x, name: typeof r.name === 'string' && r.name ? r.name.slice(0, 60) : undefined, dist: num(r.dist, 0, 1e6), mov: num(r.mov, 0, 864000), elev: r.elev == null ? null : num(r.elev, -1000, 30000), best, map: map && map.length > 2 ? map : null, ...(map && map.length > 2 && Array.isArray(r.mg) ? (() => { const g = [...new Set(r.mg.filter((i) => Number.isInteger(i) && i > 0 && i < map.length))].sort((x, y) => x - y).slice(0, 20); return g.length ? { mg: g } : {}; })() : {}), dev: typeof r.dev === 'string' && r.dev ? r.dev.slice(0, 40) : undefined, v: r.v === 'a' ? 'a' : undefined };
        });
      // CONFERÊNCIA NO INTERVALS: cada corrida tem que existir lá, ser a pé, e os números passam a ser os de lá
      const antes = (await env.BR.get('a:' + b.athlete, 'json')) || {};
      let conferido = true;
      if (runs.length) {
        const dts = runs.map((r) => r.date.slice(0, 10)).sort(), ini = new Date(Date.parse(dts[0]) - 2 * 864e5).toISOString().slice(0, 10), fim = new Date(Date.now() + 2 * 864e5).toISOString().slice(0, 10);
        const L = await atividadesIcu(b.athlete, b.key, b.token, ini, fim);
        if (L) {
          const M = new Map(L.map((x) => [String(x.id), x]));
          for (let i = runs.length - 1; i >= 0; i--) {
            const r = runs[i], x = M.get(String(r.id)), d = x ? distIcu(x) : 0;
            if (!x || !aPe(x.type) || !(d > 0) || !(+x.moving_time > 0)) { runs.splice(i, 1); continue; }
            r.dist = d; r.mov = Math.round(+x.moving_time); r.date = String(x.start_date_local || r.date).slice(0, 16);
            r.elev = x.total_elevation_gain == null ? null : Math.round(+x.total_elevation_gain);
            // melhores tempos: não podem passar da distância nem ser mais rápidos que o recorde mundial (~6,6 m/s)
            for (const k of Object.keys(r.best || {})) { const dk = +k, t = r.best[k]; if (!(dk <= d * 1.02 && t >= dk / 6.6 && t <= r.mov + 120)) delete r.best[k]; }
            // trajeto: não pode ser bem maior que a distância corrida
            if (r.map && compM(r.map, r.mg) > d * 1.15 + 300) { r.map = null; delete r.mg; }
          }
        } else {
          // o Intervals não respondeu: ficam as corridas já conferidas da última vez (com a visibilidade nova) e nada novo entra
          conferido = false;
          const V = new Map(runs.map((r) => [r.id, r.v]));
          runs.length = 0; for (const r of antes.runs || []) runs.push({ ...r, v: V.has(r.id) ? V.get(r.id) : r.v });
        }
      }
      const porDia = {}; for (const r of runs) { const dd = r.date.slice(0, 10); (porDia[dd] = porDia[dd] || []).push(r); }
      // foto: a escolhida no app (JPEG pequeno) ou a do Intervals; "/no-profile-pic.png" (sem foto) vira vazio
      const foto = typeof b.foto === 'string' && b.foto.length < 40000 && /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(b.foto) ? b.foto : '';
      const doIcu = /^https:\/\//.test(a.profile_medium || '') ? a.profile_medium : '';
      // cor escolhida no mapa e áreas dominadas (polígonos fechados pelas corridas): validados e limitados
      const cor = /^#[0-9a-fA-F]{6}$/.test(String(b.cor || '')) ? String(b.cor).toLowerCase() : '';
      const terr = (Array.isArray(b.terr) && !nr ? b.terr : []).slice(0, 160).map((z) => {
        if (!z || !/^\d{4}-\d{2}-\d{2}$/.test(String(z.d || '')) || !Array.isArray(z.p)) return null;
        const p = z.p.slice(0, 150).filter((q) => Array.isArray(q) && Math.abs(q[0]) <= 90 && Math.abs(q[1]) <= 180).map((q) => [Math.round(q[0] * 1e5) / 1e5, Math.round(q[1] * 1e5) / 1e5]);
        const h = /^\d{2}:\d{2}$/.test(String(z.h || '')) ? z.h : undefined;
        const r = Number.isFinite(+z.r) && +z.r >= 120 && +z.r <= 1200 ? Math.round(+z.r) : undefined; // ritmo médio (s/km) da corrida que fechou a área
        const rl = Number.isFinite(+z.rl) && +z.rl >= 120 && +z.rl <= 1200 ? Math.round(+z.rl) : undefined; // ritmo do trecho que fechou a área
        const k = Number.isFinite(+z.k) && +z.k > 0 && +z.k < 500 ? Math.round(+z.k * 10) / 10 : undefined;
        const n = typeof z.n === 'string' && z.n ? z.n.slice(0, 40) : undefined;
        if (p.length < 3) return null;
        // a área tem que caber numa corrida conferida daquele dia: um circuito de L metros cerca no máximo L²/4π e não passa de L/2 de ponta a ponta
        const dia = porDia[z.d] || [];
        if (!dia.length) return null;
        const L = Math.max(...dia.map((x) => x.dist)), Pm = Math.min(...dia.map((x) => x.mov / x.dist * 1000));
        if (areaM2(p) > 1.1 * L * L / (4 * Math.PI)) return null;
        let diam = 0; for (let i = 0; i < p.length; i += 3) for (let j = i + 1; j < p.length; j += 3) diam = Math.max(diam, geoM(p[i], p[j]));
        if (diam > L * 0.55 + 100) return null;
        const r2 = r != null ? Math.max(r, Math.round(Pm)) : undefined, rl2 = rl != null ? Math.max(rl, Math.round(Pm * 0.7)) : undefined;
        return { d: z.d, h, r: r2, rl: rl2, k, n, p, v: z.v === 'a' ? 'a' : undefined };
      }).filter(Boolean);
      // perfil público: bio, link, selos e capa (tudo curto e validado)
      const perfil = perfilLimpo(b.perfil);
      // os detalhes (x) saem do resumo e vão para 'xr:<atleta>', lidos só quando um amigo abre a corrida
      const X = {};
      for (const r of runs) { if (r.x) { const x = limpaX(r.x); if (x && r.id != null) X[String(r.id).slice(0, 40)] = { ...x, v: r.v }; } delete r.x; }
      // seguidores e seguindo: contados aqui, não o que o app manda
      if (perfil) { const f = await lerF(env, b.athlete); perfil.seg = (f.seg || []).length; perfil.sgd = (f.fol || []).length; }
      // XP: no máximo o que as corridas do Intervals justificam; área escondida (zona de privacidade): no máximo o que as corridas conferidas cercariam
      const xpTeto = await tetoXp(env, b.athlete, b.key, b.token);
      let xp = Math.max(0, Math.min(1e6, Math.round(Number(b.xp) || 0)));
      xp = xpTeto != null ? Math.min(xp, xpTeto) : Math.min(xp, antes.xp != null ? antes.xp : xp);
      const hzTeto = runs.reduce((t, r) => t + (r.dist / 1000) ** 2 / (4 * Math.PI), 0);
      const hz = Number.isFinite(+b.hz) && +b.hz > 0 && !nr ? Math.min(3, hzTeto, Math.round(+b.hz * 1e4) / 1e4) : 0;
      for (const id of Object.keys(X)) if (!runs.some((r) => String(r.id) === id)) delete X[id];
      if (conferido) { if (Object.keys(X).length) await env.BR.put('xr:' + b.athlete, JSON.stringify(X)); else await env.BR.delete('xr:' + b.athlete); } // sem conferência, os detalhes antigos ficam
      const reg = { id: b.athlete, name: a.name || b.athlete, pic: foto || doIcu, sex: a.sex || '', cor, terr, runs, perfil, ...(hz > 0 ? { hz: Math.round(hz * 1e4) / 1e4 } : {}), xp, ...(nr ? { nr: 1 } : {}), desde: await (async () => { try { const p = await env.BR.get('pio:' + b.athlete, 'json'); return p && +p.t > 0 ? +p.t : undefined; } catch (e) { return undefined; } })(), at: Date.now() };
      await env.BR.put('a:' + b.athlete, JSON.stringify(reg));
      await trocaNoSnap(env, b.athlete, reg);
      return json(req, { ok: true, runs: runs.length, conferido });
    }

    // reserva do login: só repassa a troca do código ao Intervals (cliente público, sem senha do app)
    if (req.method === 'POST' && url.pathname === '/oauth/token') {
      let b;
      try { b = JSON.parse(await req.text()); } catch (e) { return json(req, { erro: 'json inválido' }, 400); }
      if (String(b.client_id) !== OAUTH_ID || !b.code || !b.code_verifier) return json(req, { erro: 'pedido inválido' }, 400);
      const f = new URLSearchParams({ client_id: OAUTH_ID, code: b.code, code_verifier: b.code_verifier, redirect_uri: b.redirect_uri || '', grant_type: 'authorization_code' });
      const r = await fetch('https://intervals.icu/api/oauth/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: f });
      return new Response(await r.text(), { status: r.status, headers: { 'Content-Type': 'application/json', ...cors(req) } });
    }

    if (req.method === 'GET' && url.pathname === '/social') {
      const ks = [...new Set(String(url.searchParams.get('k') || '').split(',').filter((k) => CHAVE.test(k)))].slice(0, 60);
      const [eu, nao] = await exigeLogin(req); if (nao) return nao;
      const out = {}, cache = new Map();
      await Promise.all(ks.map(async (k) => { const [d, ac] = k.split(':'); if (await restritaPara(env, d, ac, eu, cache)) return; const v = await env.BR.get('s:' + k, 'json'); if (v) out[k] = v; }));
      return json(req, out, 200, { 'Cache-Control': 'no-store' });
    }

    if (req.method === 'POST' && url.pathname === '/social') {
      const txt = await req.text();
      if (txt.length > 4000) return json(req, { erro: 'pedido grande demais' }, 413);
      let b;
      try { b = JSON.parse(txt); } catch (e) { return json(req, { erro: 'json inválido' }, 400); }
      const a = await confere(b.athlete, b.key, b.token);
      if (!a) return json(req, { erro: 'chave não confere com o atleta' }, 403);
      const r = await social(env, a, b);
      return json(req, r, r.erro ? 400 : 200);
    }

    if (req.method === 'GET' && url.pathname === '/fotos') {
      const dono = url.searchParams.get('dono') || '';
      if (!/^i\d{1,12}$/.test(dono)) return json(req, { erro: 'atleta inválido' }, 400);
      const [eu, nao] = await exigeLogin(req); if (nao) return nao;
      const cache = new Map(), L = (await env.BR.get('g:' + dono, 'json')) || [], ok = [];
      for (const f of L) if (!(await restritaPara(env, dono, f.a, eu, cache))) ok.push(f);
      return json(req, ok, 200, { 'Cache-Control': 'no-store' });
    }

    // em que passo do primeiro uso (questionário) cada pessoa está: o administrador vê onde trava
    if (req.method === 'POST' && url.pathname === '/onb') {
      let b;
      try { b = JSON.parse(await req.text()); } catch (e) { return json(req, { erro: 'json inválido' }, 400); }
      const a = await confere(b.athlete, b.key, b.token);
      if (!a) return json(req, { erro: 'chave não confere com o atleta' }, 403);
      if (!/^[a-z0-9]{2,12}$/.test(String(b.passo || ''))) return json(req, { erro: 'passo inválido' }, 400);
      const k = 'ob:' + b.athlete, atual = await env.BR.get(k, 'json');
      if (!atual || atual.p !== 'pronto' || b.passo === 'pronto') await env.BR.put(k, JSON.stringify({ p: b.passo, t: Date.now() }));
      return json(req, { ok: true });
    }
    // foto de perfil (k=p) e de capa (k=c) em alta qualidade: o registro público guarda só a miniatura; a grande fica aqui e é lida ao tocar na foto
    if (req.method === 'GET' && url.pathname === '/avatar') {
      const id = url.searchParams.get('id') || '', k = url.searchParams.get('k') === 'c' ? 'c' : 'p';
      if (!/^i\d{1,12}$/.test(id)) return json(req, { erro: 'atleta inválido' }, 400);
      const v = await env.BR.get('av:' + id + ':' + k);
      if (!v) return json(req, { erro: 'sem foto grande' }, 404);
      const bin = Uint8Array.from(atob(v), (c) => c.charCodeAt(0));
      return new Response(bin, { headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=86400', ...cors(req) } });
    }
    if (req.method === 'POST' && url.pathname === '/avatar') {
      const txt = await req.text();
      if (txt.length > 480000) return json(req, { erro: 'foto grande demais' }, 413);
      let b;
      try { b = JSON.parse(txt); } catch (e) { return json(req, { erro: 'json inválido' }, 400); }
      const a = await confere(b.athlete, b.key, b.token);
      if (!a) return json(req, { erro: 'chave não confere com o atleta' }, 403);
      if (await contaExcluida(env, b.athlete, false)) return json(req, { erro: 'conta excluída', excluido: true }, 410);
      const k = b.k === 'c' ? 'c' : 'p', f = typeof b.foto === 'string' ? b.foto : '';
      if (!f) { await env.BR.delete('av:' + b.athlete + ':' + k); return json(req, { ok: true }); }
      const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(f);
      if (!m || m[1].length > 360000) return json(req, { erro: 'foto inválida' }, 400);
      await env.BR.put('av:' + b.athlete + ':' + k, m[1]);
      return json(req, { ok: true });
    }

    if (req.method === 'GET' && url.pathname === '/foto') {
      const [dono, act, pid] = String(url.searchParams.get('k') || '').split(':');
      if (!/^i\d{1,12}$/.test(dono || '') || !ACT.test(act || '') || !PID.test(pid || '')) return json(req, { erro: 'foto inválida' }, 400);
      const v = await env.BR.get('p:' + dono + ':' + act + ':' + pid, 'arrayBuffer');
      if (!v) return json(req, { erro: 'foto não encontrada' }, 404);
      return new Response(v, { headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=31536000, immutable', ...cors(req) } });
    }

    if (req.method === 'POST' && url.pathname === '/foto') {
      const txt = await req.text();
      if (txt.length > MAXIMG + 2000) return json(req, { erro: 'foto grande demais' }, 413);
      let b;
      try { b = JSON.parse(txt); } catch (e) { return json(req, { erro: 'json inválido' }, 400); }
      const a = await confere(b.athlete, b.key, b.token);
      if (!a) return json(req, { erro: 'chave não confere com o atleta' }, 403);
      const r = await fotos(env, b.athlete, b);
      return json(req, r, r.erro ? 400 : 200);
    }

    if (req.method === 'POST' && (url.pathname === '/marcar' || url.pathname === '/marcados')) {
      const txt = await req.text();
      if (txt.length > 120000) return json(req, { erro: 'pedido grande demais' }, 413);
      let b;
      try { b = JSON.parse(txt); } catch (e) { return json(req, { erro: 'json inválido' }, 400); }
      const a = await confere(b.athlete, b.key, b.token);
      if (!a) return json(req, { erro: 'chave não confere com o atleta' }, 403);
      if (url.pathname === '/marcar') { const r = await marcar(env, a, b); return json(req, r, r.erro ? 400 : 200); }
      // marcados: a lista de corridas em que a pessoa foi marcada; acao 'remover' tira uma delas
      let L = (await env.BR.get('m:' + b.athlete, 'json')) || [];
      if (b.acao === 'remover' && ATV.test(String(b.act || ''))) {
        L = L.filter((e) => !(e.de === b.de && e.act === b.act)); await env.BR.put('m:' + b.athlete, JSON.stringify(L));
        const k = 'mo:' + b.de + ':' + b.act, o = await env.BR.get(k, 'json');
        if (o) { o.amigos = (o.amigos || []).filter((x) => x !== b.athlete); if (o.amigos.length) await env.BR.put(k, JSON.stringify(o)); else await env.BR.delete(k); }
      }
      return json(req, { ok: true, lista: L });
    }

    if (req.method === 'GET' && url.pathname === '/juntos') {
      const ks = [...new Set(String(url.searchParams.get('k') || '').split(',').filter((k) => /^i\d{1,12}:[A-Za-z0-9_-]{1,40}$/.test(k)))].slice(0, 60);
      const [eu, nao] = await exigeLogin(req); if (nao) return nao;
      const out = {}, cache = new Map();
      await Promise.all(ks.map(async (k) => { const [d, ac] = k.split(':'); if (await restritaPara(env, d, ac, eu, cache)) return; const v = await env.BR.get('mo:' + k, 'json'); if (v && v.amigos && v.amigos.length) out[k] = v.amigos; }));
      return json(req, out, 200, { 'Cache-Control': 'no-store' });
    }

    // imagem pronta de uma medalha (pública: o id é aleatório e a medalha aparece no perfil)
    if (req.method === 'GET' && url.pathname.startsWith('/medalha/img/')) {
      const id = url.pathname.slice(13);
      if (!MP_ID.test(id)) return json(req, { erro: 'inválido' }, 400);
      const s = await env.BR.get('mi:' + id);
      const m = s && s.match(/^data:image\/(png|webp);base64,(.+)$/);
      if (!m) return new Response('não encontrada', { status: 404, headers: cors(req) });
      const bin = Uint8Array.from(atob(m[2]), (c) => c.charCodeAt(0));
      return new Response(bin, { headers: { 'Content-Type': 'image/' + m[1], 'Cache-Control': 'public, max-age=86400', ...cors(req) } });
    }

    if (req.method === 'POST' && url.pathname === '/medalha') {
      const txt = await req.text();
      if (txt.length > MAX_IMG_MED + 4000) return json(req, { erro: 'pedido grande demais' }, 413);
      let b;
      try { b = JSON.parse(txt); } catch (e) { return json(req, { erro: 'json inválido' }, 400); }
      const a = await confere(b.athlete, b.key, b.token);
      if (!a) return json(req, { erro: 'chave não confere com o atleta' }, 403);
      const r = await medalha(env, a, b);
      return json(req, r, r.erro ? 400 : 200, { 'Cache-Control': 'no-store' });
    }

    // cópia de segurança do app de cada pessoa (plano, treinos editados, esforço...): privada, só o dono lê e grava
    if (req.method === 'GET' && url.pathname === '/evento') {
      const ev = String(url.searchParams.get('ev') || '');
      if (!EVENTOS_OK.includes(ev)) return json(req, { erro: 'evento inválido' }, 400);
      { const [, nao] = await exigeLogin(req); if (nao) return nao; }
      return json(req, evLista((await env.BR.get('ev:' + ev, 'json')) || { ins: {} }), 200, { 'Cache-Control': 'no-store' });
    }

    if (req.method === 'POST' && url.pathname === '/evento') {
      const txt = await req.text();
      if (txt.length > 4000) return json(req, { erro: 'pedido grande demais' }, 413);
      let b;
      try { b = JSON.parse(txt); } catch (e) { return json(req, { erro: 'json inválido' }, 400); }
      const a = await confere(b.athlete, b.key, b.token);
      if (!a) return json(req, { erro: 'chave não confere com o atleta' }, 403);
      const r = await evento(env, a, b);
      return json(req, r, r.erro ? 400 : 200);
    }

    if (req.method === 'POST' && url.pathname === '/dados') {
      const txt = await req.text();
      if (txt.length > 900000) return json(req, { erro: 'dados grandes demais' }, 413);
      let b;
      try { b = JSON.parse(txt); } catch (e) { return json(req, { erro: 'json inválido' }, 400); }
      const a = await confere(b.athlete, b.key, b.token);
      if (!a) return json(req, { erro: 'chave não confere com o atleta' }, 403);
      if (await contaExcluida(env, b.athlete, b.novo)) return json(req, { erro: 'conta excluída', excluido: true }, 410);
      const k = 'u:' + b.athlete;
      if (b.acao === 'gravar') {
        await marcaEntrada(env, b.athlete, a && a.name);
        if (!b.dados || typeof b.dados !== 'object') return json(req, { erro: 'sem dados' }, 400);
        // a capa do perfil volta para a tela de outras pessoas (ficha do admin): só aceita JPEG em base64 puro
        if (b.dados.perfil && typeof b.dados.perfil === 'object' && b.dados.perfil.capaImg !== undefined && !(typeof b.dados.perfil.capaImg === 'string' && /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(b.dados.perfil.capaImg))) delete b.dados.perfil.capaImg;
        let at;
        if (b.base !== undefined) {
          // app novo (22/12/2026): manda a versão que leu por último; se outro aparelho gravou depois, devolve 409 para o app juntar antes de gravar. A hora é a do servidor.
          const cur = await env.BR.get(k, 'json'), ca = (cur && +cur.at) || 0;
          if (ca > (+b.base || 0)) return json(req, { erro: 'outro aparelho gravou antes', conflito: true, at: ca }, 409);
          at = Math.max(Date.now(), ca + 1);
        } else at = Number.isFinite(+b.at) ? Math.min(+b.at, Date.now() + 60e3) : Date.now(); // app antigo
        await env.BR.put(k, JSON.stringify({ at, dados: b.dados }));
        return json(req, { ok: true, at });
      }
      return json(req, (await env.BR.get(k, 'json')) || { at: 0, dados: null }, 200, { 'Cache-Control': 'no-store' });
    }

    // contagem de seguidores e de quem a pessoa segue (até 20 de uma vez)
    if (req.method === 'GET' && url.pathname === '/seg') {
      { const [, nao] = await exigeLogin(req); if (nao) return nao; }
      const ids = String(url.searchParams.get('ids') || '').split(',').filter((x) => /^i\d{1,12}$/.test(x)).slice(0, 20);
      const out = {};
      await Promise.all(ids.map(async (id) => { const f = await lerF(env, id); out[id] = { s: f.seg.length, g: f.fol.length }; }));
      return json(req, out, 200, { 'Cache-Control': 'no-store' });
    }

    // ficha completa de uma corrida de outra pessoa (sem sensação nem território); "só amigos" só para quem é amigo mútuo
    if (req.method === 'POST' && url.pathname === '/x') {
      let b;
      try { b = JSON.parse(await req.text()); } catch (e) { return json(req, { erro: 'json inválido' }, 400); }
      const a = await confere(b.athlete, b.key, b.token);
      if (!a) return json(req, { erro: 'chave não confere com o atleta' }, 403);
      if (!/^i\d{1,12}$/.test(String(b.dono || '')) || !/^[A-Za-z0-9_-]{1,40}$/.test(String(b.act || ''))) return json(req, { erro: 'corrida inválida' }, 400);
      if (b.athlete !== b.dono && ((await lerBl(env, b.dono)).includes(b.athlete) || (await lerBl(env, b.athlete)).includes(b.dono))) return json(req, { erro: 'não permitido' }, 403);
      const X = (await env.BR.get('xr:' + b.dono, 'json')) || {};
      const e = X[b.act];
      if (!e) return json(req, { erro: 'sem detalhes' }, 404);
      if (e.v === 'a' && b.athlete !== b.dono && !(await lerF(env, b.dono)).friends.includes(b.athlete)) return json(req, { erro: 'só amigos' }, 403);
      const { v, ...x } = e;
      return json(req, { ok: true, x }, 200, { 'Cache-Control': 'no-store' });
    }

    // ---------- planejador de rotas ----------
    if (req.method === 'POST' && (url.pathname === '/rota' || url.pathname === '/rotas')) {
      let b;
      try { b = JSON.parse(await req.text()); } catch (e) { return json(req, { erro: 'json inválido' }, 400); }
      const a = await confere(b.athlete, b.key, b.token);
      if (!a) return json(req, { erro: 'chave não confere com o atleta' }, 403);
      if (await contaExcluida(env, b.athlete, b.novo)) return json(req, { erro: 'conta excluída', excluido: true }, 410);
      if (url.pathname === '/rota') {
        const pts = Array.isArray(b.pts) ? b.pts.slice(0, 60) : [];
        if (pts.length < 2 || pts.some((q) => !Array.isArray(q) || !isFinite(q[0]) || !isFinite(q[1]) || Math.abs(q[0]) > 180 || Math.abs(q[1]) > 90)) return json(req, { erro: 'pontos inválidos' }, 400);
        const agora = Date.now(), L = (RLIM.get(b.athlete) || []).filter((t) => agora - t < 60e3);
        if (L.length >= 40) return json(req, { erro: 'muitas rotas seguidas, espere um pouco' }, 429);
        L.push(agora); RLIM.set(b.athlete, L); if (RLIM.size > 500) RLIM.clear();
        const cs = pts.map((q) => (+q[0]).toFixed(5) + ',' + (+q[1]).toFixed(5)).join(';');
        const hit = RCACHE.get(cs);
        if (hit && agora - hit.t < 6 * 3600e3) return json(req, hit.v);
        const ctl = new AbortController(), tm = setTimeout(() => ctl.abort(), 9000);
        try {
          const r = await fetch('https://routing.openstreetmap.de/routed-foot/route/v1/foot/' + cs + '?overview=full&geometries=geojson&continue_straight=false', { headers: { 'User-Agent': 'StepOn/1.0 (planejador de rotas)' }, signal: ctl.signal });
          const d = r.ok ? await r.json() : null;
          const rt = d && d.routes && d.routes[0];
          if (!rt) return json(req, { erro: 'sem caminho a pé entre esses pontos' }, 404);
          const v = { ok: true, km: rt.distance / 1000, coords: rt.geometry.coordinates.map((q) => [+q[0].toFixed(5), +q[1].toFixed(5)]) };
          if (RCACHE.size > 200) RCACHE.clear();
          RCACHE.set(cs, { t: agora, v });
          return json(req, v);
        } catch (e) { return json(req, { erro: 'serviço de rotas indisponível' }, 502); } finally { clearTimeout(tm); }
      }
      const kk = 'ro:' + b.athlete;
      let lista = (await env.BR.get(kk, 'json')) || [];
      if (b.acao === 'salva') {
        const r = b.rota || {};
        const id = /^[A-Za-z0-9_-]{1,40}$/.test(String(r.id || '')) ? r.id : null;
        if (!id || !Array.isArray(r.pts) || r.pts.length < 2 || r.pts.length > 80) return json(req, { erro: 'rota inválida' }, 400);
        const item = { id, nome: String(r.nome || 'Rota').slice(0, 60), pts: r.pts.slice(0, 80), coords: Array.isArray(r.coords) ? r.coords.slice(0, 4000) : [], km: +r.km || 0, alvo: +r.alvo || 0, data: /^\d{4}-\d{2}-\d{2}$/.test(String(r.data || '')) ? r.data : null, lens: Array.isArray(r.lens) ? r.lens.slice(0, 80).map((n) => n | 0) : null, marcas: Array.isArray(r.marcas) ? r.marcas.slice(0, 40) : [], modo: r.modo === 'reta' ? 'reta' : 'ruas', t: Date.now() };
        const i = lista.findIndex((x) => x.id === id);
        if (i >= 0) lista[i] = item; else { if (lista.length >= 30) return json(req, { erro: 'limite de 30 rotas salvas' }, 400); lista.push(item); }
        if (JSON.stringify(lista).length > 900_000) return json(req, { erro: 'rotas grandes demais' }, 413);
        await env.BR.put(kk, JSON.stringify(lista));
      } else if (b.acao === 'apaga') {
        lista = lista.filter((x) => x.id !== b.id);
        await env.BR.put(kk, JSON.stringify(lista));
      }
      return json(req, { ok: true, rotas: lista });
    }

    if (req.method === 'POST' && url.pathname === '/amigos') {
      let b;
      try { b = JSON.parse(await req.text()); } catch (e) { return json(req, { erro: 'json inválido' }, 400); }
      const a = await confere(b.athlete, b.key, b.token);
      if (!a) return json(req, { erro: 'chave não confere com o atleta' }, 403);
      const r = await amigos(env, b.athlete, b.acao || 'lista', b.alvo);
      return json(req, r, r.erro ? 400 : 200);
    }

    if (req.method === 'POST' && ['/excluir', '/bloquear', '/denunciar', '/denuncias', '/conta', '/pioneiros', '/usuarios', '/usuario'].includes(url.pathname)) {
      let b;
      try { b = JSON.parse(await req.text()); } catch (e) { return json(req, { erro: 'json inválido' }, 400); }
      const a = await confere(b.athlete, b.key, b.token);
      if (!a) return json(req, { erro: 'chave não confere com o atleta' }, 403);
      if (url.pathname === '/pioneiros') { if (b.athlete !== ADMIN_MED) return json(req, { erro: 'só o administrador' }, 403); return json(req, await pioneiros(env)); }
      if (url.pathname === '/usuario') { if (b.athlete !== ADMIN_MED) return json(req, { erro: 'só o administrador' }, 403); const r = await usuarioDetalhe(env, String(b.alvo || '')); return json(req, r, r.erro ? 404 : 200); }
      if (url.pathname === '/usuarios') { if (b.athlete !== ADMIN_MED) return json(req, { erro: 'só o administrador' }, 403); return json(req, await usuarios(env)); }
      if (url.pathname === '/conta') { if (await contaExcluida(env, b.athlete, b.novo)) return json(req, { erro: 'conta excluída', excluido: true }, 410); await marcaEntrada(env, b.athlete, a && a.name); const r = await contaStepOn(env, b.athlete, a, b.acao || 'ver', b); return json(req, r, r.erro ? 400 : 200); }
      if (url.pathname === '/excluir') { if (b.confirmar !== 'EXCLUIR') return json(req, { erro: 'confirmação ausente' }, 400); { const d0 = +(await env.BR.get('del:' + b.athlete)) || 0; if (Date.now() - d0 < 600e3) return json(req, { ok: true, ja: true }); } return json(req, await excluirConta(env, b.athlete)); }
      if (url.pathname === '/bloquear') { const r = await bloquear(env, b.athlete, b.acao || 'lista', b.alvo); return json(req, r, r.erro ? 400 : 200); }
      if (url.pathname === '/denunciar') { const r = await denunciar(env, b.athlete, b); return json(req, r, r.erro ? 400 : 200); }
      if (b.athlete !== ADMIN_MED) return json(req, { erro: 'só o administrador' }, 403);
      return json(req, await denuncias(env, b));
    }

    return json(req, { app: 'StepOn', rotas: ['GET /all', 'POST /publish', 'DELETE /me', 'POST /rota', 'POST /rotas', 'POST /amigos', 'GET /social', 'POST /social', 'GET /fotos', 'GET /foto', 'POST /foto', 'POST /marcar', 'POST /marcados', 'GET /juntos', 'POST /dados', 'POST /oauth/token'] });
  },
};

// Camada de proteção por fora de todas as rotas (22/12/2026; limites na memória do servidor, por região: segura o grosso do abuso sem custo extra)
const GL = new Map(), GLL = new Map(), GFALHA = new Map();
const guarda = (m, k, janela, agora) => { const L = (m.get(k) || []).filter((t) => agora - t < janela); m.set(k, L); if (m.size > 2000) m.clear(); return L; };
export default {
  async fetch(req, env) {
    const agora = Date.now(), ip = req.headers.get('CF-Connecting-IP') || 'x', escreve = req.method !== 'GET' && req.method !== 'OPTIONS' && req.method !== 'HEAD';
    const resp = (st, msg) => new Response(JSON.stringify({ erro: msg }), { status: st, headers: { 'Content-Type': 'application/json', ...cors(req), 'Retry-After': '60' } });
    if (req.method !== 'OPTIONS') {
      // leitura: até 600 por minuto por endereço; e quem errou a chave muitas vezes fica parado também nas leituras
      if (!escreve) { const L = guarda(GLL, ip, 60e3, agora); if (L.length >= 600) return resp(429, 'muitos pedidos, aguarde um minuto'); L.push(agora);
        if (guarda(GFALHA, ip, 600e3, agora).length >= 40) return resp(429, 'muitas tentativas com chave errada, aguarde 10 minutos'); }
    }
    if (escreve) {
      // escrita vinda de um site que não é o do StepOn: recusa
      const o = req.headers.get('Origin');
      if (o && !ORIGENS.includes(o)) return resp(403, 'origem não permitida');
      // até 300 escritas por minuto por endereço (uso normal fica muito abaixo)
      const L = guarda(GL, ip, 60e3, agora);
      if (L.length >= 300) return resp(429, 'muitos pedidos, aguarde um minuto');
      L.push(agora);
      // quem erra a chave muitas vezes fica 10 minutos parado (impede usar o servidor para testar chaves do Intervals)
      if (guarda(GFALHA, ip, 600e3, agora).length >= 40) return resp(429, 'muitas tentativas com chave errada, aguarde 10 minutos');
    }
    const r = await H.fetch(req, env);
    // só conta a recusa de chave (não as recusas normais, como "só o administrador"): na rede do celular muita gente divide o mesmo endereço
    if (req.method !== 'OPTIONS' && r.status === 403) { try { const j = await r.clone().json(); if (j && /chave não confere/.test(j.erro || '')) guarda(GFALHA, ip, 600e3, agora).push(agora); } catch (e) {} }
    return r;
  },
};
