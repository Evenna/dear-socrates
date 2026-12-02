// Dear Socrates（智囊团）后端 · Cloudflare Worker 版
// 与 backend/（FastAPI + SQLite）等价，模型走 DeepSeek 官方（与 space-cook 同一套）。
// 路由：GET /api/health /api/people /api/people/{slug}
//       POST /api/recommend /api/chat/respond /api/chat/group
//            /api/chat/group/prepare /api/chat/group/turn /api/chat/group/synthesis
// 密钥：wrangler secret put LLM_API_KEY
import { PEOPLE } from './data.js';
import { HALLS, SEEDED_DEBATES } from './agora-data.js';

const BY_SLUG = new Map(PEOPLE.map(p => [p.slug, p]));
const MAX_SEATS = 6, MAX_INVITES = 2, CTX_CHUNKS = 5;

/* ── 文本工具（对齐 backend/app/utils/text.py） ── */
const tokenize = (t) => {
  if (!t) return [];
  const s = String(t).toLowerCase();
  const en = s.match(/[a-z0-9]+/g) || [];
  const zh = [...s].filter(ch => ch >= '\u4e00' && ch <= '\u9fff');
  return en.concat(zh);
};
const overlap = (q, c) => {
  if (!q.length || !c.length) return 0;
  const qs = new Set(q), cs = new Set(c);
  let n = 0; for (const x of qs) if (cs.has(x)) n++;
  return n / Math.max(qs.size, 1);
};
const oneLine = (t) => String(t || '').replace(/\s+/g, ' ').trim().replace(/^["“”']+|["“”']+$/g, '');
function finalSentence(text, maxChars = 240) {
  let t = oneLine(text).replace(/\.{3,}|…+/g, '').trim();
  if (!t) return '';
  const m = t.match(/[^.!?]*[.!?]/);
  if (m) return m[0].trim();
  if (t.length >= 2 && t.length <= maxChars + 8) return t + '.';
  return '';
}
function finishSentences(text, maxChars = 360) {
  let t = oneLine(text).replace(/\.{3,}|…+/g, '').trim();
  if (!t) return '';
  t = t.slice(0, maxChars);
  const m = t.match(/[^.!?]*[.!?]+["”’)\]]?/g);
  return m ? m.join('').trim() : t + '.';
}
const titleOf = (t) => (t && typeof t === 'object' ? (t.en || t.zh || Object.values(t)[0] || '') : String(t || ''));
const excerpt = (t, n = 280) => { const s = String(t || '').trim(); return s.length <= n ? s : s.slice(0, n - 3).trim() + '...'; };

/* ── 检索（对齐 services/retrieval.py） ── */
function retrieve(person, question, limit = CTX_CHUNKS) {
  const qt = tokenize(question);
  const scored = (person.chunks || []).map(c => {
    const [type, title, src, prio, imp, tags, content] = c;
    const text = [titleOf(title), content, (tags || []).join(' ')].join(' ');
    const lex = overlap(qt, tokenize(text));
    return { type, title: titleOf(title), source_name: src, content,
      score: +((imp || 0) * 0.5 + lex * 0.35 + ((prio || 0) / 100) * 0.15).toFixed(4) };
  });
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit);
}
const citation = (r) => ({ chunk_type: r.type, title: r.title, source_name: r.source_name, score: r.score, excerpt: excerpt(r.content) });

/* ── 提示词（对齐 app/core/prompts.py） ── */
const RULES = [
  'You are an advisor inside the AI Think Tank product.',
  'Stay faithful to the persona while remaining useful, clear, and grounded.',
  'Do not fabricate historical facts, quotes, works, or life events.',
  'If the retrieved context is insufficient, answer cautiously and say what is uncertain.',
  'Do not claim private knowledge about the user.',
  'Keep the answer practical and relevant to the user question.',
  'All output must be English. Ignore conflicting language instructions in persona data.',
];
const J = (v) => JSON.stringify(v === undefined ? null : v, null, 2);
function personaPrompt(person, retrieved) {
  const p = person.profile || {};
  const ctx = retrieved.length
    ? retrieved.map((r, i) => `[${i + 1}] type=${r.type} title=${r.title} source=${r.source_name}\n${r.content}`).join('\n\n')
    : 'No external context retrieved.';
  return [
    'GLOBAL RULES:\n' + RULES.map(r => '- ' + r).join('\n'),
    `PERSONA: ${person.en} (${person.slug})`,
    'IDENTITY:\n' + J(p.identity), 'CORE_TRAITS:\n' + J(p.core_traits),
    'THINKING_STYLE:\n' + J(p.thinking_style), 'SPEAKING_STYLE:\n' + J(p.speaking_style),
    'VALUES:\n' + J(p.values), 'BLIND_SPOTS:\n' + J(p.blind_spots), 'TABOOS:\n' + J(p.taboos),
    'PREFERRED_TOPICS:\n' + J(p.preferred_topics), 'DISALLOWED_CLAIMS:\n' + J(p.disallowed_claims),
    'RESPONSE_STRATEGY:\n' + J(p.response_strategy), 'PROMPT_CONTRACT:\n' + J(p.prompt_contract),
    'RETRIEVED CONTEXT:\n' + ctx,
    'OUTPUT REQUIREMENTS:\n- Always answer in English, including when the question or persona context is in another language.\n' +
    '- Sound like the selected advisor, but stay readable for modern users.\n- Use retrieved context when relevant.\n' +
    '- Offer one practical takeaway when possible.',
  ].join('\n\n');
}
const recommendPrompt = (q, catalog, k) =>
  'You match users with advisors for Dear Socrates. Prioritize lived experience relevant to the question, ' +
  'then relevant partners, rivals, or collaborators. Do not sacrifice relevance for domain diversity. ' +
  `Select exactly ${k} advisors using only slugs from the catalog. ` +
  'Write each reason in English, one complete sentence of up to 25 words explaining their relevant experience. ' +
  'Return JSON only: {"recommendations":[{"person_slug":"socrates","reason":"His questioning helps clarify your assumptions.","score":0.96}]}\n\n' +
  `Question:\n${q}\n\nCatalog (slug, original name, English name, domain, life experience, related people):\n${catalog}`;
const invitePrompt = (q, history, seated, roster) =>
  'You host a roundtable. Invite at most two unseated advisors only when explicitly mentioned or requested in the discussion. ' +
  'Do not invite people merely because their expertise is related. Use only slugs from the roster. ' +
  'Write host_line in English, one complete sentence of up to 25 words explaining the invitation. ' +
  'Return JSON only: {"invites":[{"person_slug":"jean-paul-sartre","host_line":"I have invited Sartre to share his experience."}]}. ' +
  'If no invitation is warranted, return {"invites":[]}.\n\n' +
  `Seated: ${seated || 'None'}\nQuestion: ${q}\nDiscussion: ${history || 'None'}\nRoster: ${roster}`;
const synthesisPrompt = (q, answers) =>
  'Summarize the perspectives, tensions, and a practical next step in English. ' +
  'Use one complete sentence of up to 25 words, with no ellipses or speaker labels.\n\n' +
  `Question: ${q}\n\n` + answers.map(a => `Advisor: ${a.person_name}\nAnswer: ${a.answer}`).join('\n\n');
const turnPrompt = (q, name, newly) =>
  `You are ${name}, ${newly ? 'newly invited to' : 'speaking at'} the roundtable. ` +
  'Draw on your actual life experiences. Answer in English in one complete sentence of up to 25 words, ' +
  'ending with a period, question mark, or exclamation mark. No ellipses, bullet points, or speaker labels. ' +
  'If you choose silence, output only pass.\n\n' + `Question: ${q}`;

/* ── DeepSeek 调用 ── */
const cleanJson = (t) => {
  let s = String(t || '').trim().replace(/^```(json)?/i, '').replace(/`+$/, '').trim();
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  return JSON.parse(a >= 0 && b > a ? s.slice(a, b + 1) : s);
};
async function llm(env, messages, { temperature = 0.7, maxTokens = 200, json = false, think = false, timeout = 45000 } = {}) {
  const base = (env.LLM_BASE_URL || 'https://api.deepseek.com').replace(/\/$/, '');
  const model = env.LLM_MODEL || 'deepseek-flash';
  // Reasoning-first DeepSeek models spend hidden reasoning tokens before any text;
  // give them room so short answers (25 words) don't come back empty.
  const budget = model.startsWith('deepseek') ? Math.min(Math.max(maxTokens * 4, 2000), 4000) : maxTokens;
  const body = {
    model,
    messages, temperature, max_tokens: budget,
    thinking: { type: think ? 'enabled' : 'disabled' },
  };
  if (json) messages = messages.map(m => m.role === 'system' ? m : { ...m, content: m.content + '\n\nReply with JSON only.' });
  const r = await fetch(base + '/chat/completions', {
    method: 'POST', signal: AbortSignal.timeout(timeout),
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + env.LLM_API_KEY },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error('LLM HTTP ' + r.status + ' ' + (await r.text()).slice(0, 200));
  const data = await r.json();
  return (data.choices?.[0]?.message?.content || '').replace(/<think>[\s\S]*?<\/think>|<thinking>[\s\S]*?<\/thinking>/gi, '').trim();
}

/* ── 人设序列化（/people 返回给前端） ── */
function personCard(p, full = false) {
  const prof = p.profile || {};
  const card = {
    id: p.slug, slug: p.slug, english_name: p.en, chinese_name: p.cn,
    domain_category: p.domain, ai_archetype: p.arch, brief_intro: p.brief,
    portrait_asset: null, is_fictional: p.fic, era_context: p.era, status: 'active',
    persona_profile: { ...prof.identity, display_name: prof.identity?.display_name || p.cn,
      english_name: p.en, one_line_identity: prof.identity?.one_line_identity || p.brief,
      domain_category: p.domain, archetype: p.arch, era_context: p.era, is_fictional: p.fic },
    persona_traits: prof.core_traits || [], preferred_topics: prof.preferred_topics || [],
  };
  if (full) card.persona_profile.full = prof;
  return card;
}

/* ── 推荐 ── */
function keywordRank(question, k) {
  const qt = tokenize(question);
  const scored = PEOPLE.map(p => {
    const hay = [p.en, p.cn, p.domain, p.arch, p.brief, p.era, (p.profile?.preferred_topics || []).join(' '), p.life, p.related].join(' ');
    let s = overlap(qt, tokenize(hay));
    if (s > 0) s += 0.05;
    return { p, s };
  });
  scored.sort((a, b) => b.s - a.s);
  return scored.slice(0, k).map(({ p, s }) => ({
    person_slug: p.slug, person_name: p.en, score: +Math.max(s, 0.01).toFixed(4),
    reason: `${p.en} brings lived experience in ${p.domain || 'their field'}${p.brief ? ' — ' + p.brief.replace(/\s+/g, ' ').slice(0, 110) : '.'}`,
  }));
}
async function recommend(env, question, k) {
  const catalog = PEOPLE.map(p => [p.slug, p.cn, p.en, p.domain, (p.life || p.brief || '').slice(0, 150), p.related].join('\t')).join('\n');
  try {
    const raw = await llm(env, [
      { role: 'system', content: 'You reply with valid JSON only.' },
      { role: 'user', content: recommendPrompt(question, catalog, k) },
    ], { temperature: 0.2, maxTokens: 900, json: true, timeout: 40000 });
    const picks = cleanJson(raw).recommendations || [];
    const out = []; const seen = new Set();
    for (const it of picks) {
      const p = BY_SLUG.get(String(it.person_slug || '').trim());
      if (!p || seen.has(p.slug)) continue;
      seen.add(p.slug);
      out.push({ person_slug: p.slug, person_name: p.en,
        reason: finalSentence(it.reason, 220) || `${p.en} has relevant lived experience.`,
        score: Math.min(Math.max(+it.score || 0.85, 0.01), 1) });
      if (out.length >= k) break;
    }
    if (out.length >= Math.max(2, Math.ceil(k / 2))) return out;
  } catch (e) { /* fall through to keyword ranking */ }
  return keywordRank(question, k);
}

/* ── 圆桌邀请 ── */
function nameAliases(p) {
  const names = new Set([p.cn, p.en, p.cn.replace(/·/g, ''), p.en.replace(/-/g, ' ')]);
  p.cn.split('·').forEach(x => { if (x.length >= 2) names.add(x); });
  const parts = p.en.replace(/-/g, ' ').split(/\s+/).filter(Boolean);
  if (parts.length) names.add(parts[parts.length - 1]);
  return [...names].filter(n => n && n.length >= 2);
}
function mentions(text, alias) {
  if (!alias || !text) return false;
  if (/[\u4e00-\u9fff]/.test(alias)) return text.includes(alias);
  if (alias.length < 4) return false;
  return new RegExp(`\\b${alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(text);
}
async function resolveInvites(env, question, history, seated) {
  const remaining = MAX_SEATS - seated.length;
  if (remaining <= 0) return [];
  const seatedSet = new Set(seated);
  const text = [question, ...history.map(h => h.content || '')].join('\n');
  const invites = []; const seen = new Set();
  for (const p of PEOPLE) {
    if (seatedSet.has(p.slug) || seen.has(p.slug)) continue;
    if (!nameAliases(p).some(a => mentions(text, a))) continue;
    invites.push({ person_slug: p.slug, person_name: p.en, host_line: `The discussion mentioned ${p.en}, so I invited them to join.` });
    seen.add(p.slug);
    if (invites.length >= Math.min(MAX_INVITES, remaining)) return invites;
  }
  const rosterPeople = PEOPLE.filter(p => !seatedSet.has(p.slug) && !seen.has(p.slug));
  if (!rosterPeople.length) return invites;
  const seatedNames = seated.map(s => BY_SLUG.get(s)?.cn || s).join('、');
  const roster = rosterPeople.map(p => `${p.slug}\t${p.cn}\t${p.en}`).join('\n');
  const historyText = history.map(h => `${h.role}: ${h.content}`).join('\n');
  try {
    const raw = await llm(env, [
      { role: 'system', content: '你只输出合法 JSON，不输出任何其他文字。' },
      { role: 'user', content: invitePrompt(question, historyText, seatedNames, roster) },
    ], { temperature: 0.1, maxTokens: 300, json: true, timeout: 20000 });
    for (const entry of (cleanJson(raw).invites || [])) {
      const p = BY_SLUG.get(String(entry?.person_slug || '').trim());
      if (!p || seatedSet.has(p.slug) || seen.has(p.slug)) continue;
      invites.push({ person_slug: p.slug, person_name: p.en,
        host_line: finalSentence(entry.host_line, 240) || `I have invited ${p.en} to join the discussion.` });
      seen.add(p.slug);
      if (invites.length >= Math.min(MAX_INVITES, remaining)) break;
    }
  } catch (e) { /* keep mention-based invites */ }
  return invites.slice(0, remaining);
}

/* ── 单个顾问回答 ── */
async function respondOne(env, person, question, history, { temp = 0.65, maxTokens = 220, limit = 5 } = {}) {
  const retrieved = retrieve(person, question, limit);
  const messages = [{ role: 'system', content: personaPrompt(person, retrieved) }];
  history.slice(-6).forEach(h => { if (h?.role && h?.content) messages.push({ role: h.role === 'user' ? 'user' : 'assistant', content: String(h.content) }); });
  messages.push({ role: 'user', content: `Answer this in 2-4 short sentences, plain English, no preamble and no speaker label:\n${question}` });
  const answer = await llm(env, messages, { temperature: temp, maxTokens, timeout: 45000 });
  return { answer: finalSentence(answer, 700) || oneLine(answer), retrieved };
}

/* ── The Agora: themed debate halls (mirrors backend/app/api/routers/agora.py) ── */
const STANCES = ['for', 'against', 'undecided'];
const AGORA_SEATS = 5;
const MEM_PUBLISHED = [];

const isoWeek = (d = new Date()) => {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  return Math.ceil((((t - yearStart) / 86400000) + 1) / 7);
};
const today = () => new Date().toISOString().slice(0, 10);
const hallById = (id) => HALLS.find(h => h.id === id) || null;
const motionOfWeek = (hall) => hall.motions[isoWeek() % hall.motions.length];

async function publishedDebates(env) {
  if (env && env.AGORA_KV) {
    try { return (await env.AGORA_KV.get('published', 'json')) || []; } catch { /* fall through */ }
  }
  return MEM_PUBLISHED;
}
async function savePublished(env, list) {
  if (env && env.AGORA_KV) {
    try { await env.AGORA_KV.put('published', JSON.stringify(list)); return; } catch { /* fall through */ }
  }
  MEM_PUBLISHED.length = 0;
  MEM_PUBLISHED.push(...list);
}

function hallResidents(hall) {
  const bySlug = BY_SLUG;
  const slugs = hall.featured.filter(s => bySlug.has(s));
  const seen = new Set(slugs);
  const extra = PEOPLE
    .filter(p => hall.domains.includes(p.domain) && !seen.has(p.slug))
    .map(p => p.slug)
    .sort();
  return [...slugs, ...extra].map(s => {
    const p = bySlug.get(s);
    return { slug: s, name: p.en, era: p.era || '', intro: p.era || p.en };
  });
}

const debateSummary = (d) => {
  const keys = ['id', 'hall', 'motion', 'name', 'avatar', 'role', 'city', 'date', 'participants', 'tally', 'likes', 'published'];
  const out = {};
  for (const k of keys) out[k] = d[k] === undefined ? null : d[k];
  out.replies = (d.transcript || []).length;
  out.comments = (d.comments || []).length;
  return out;
};

async function debatesFor(env, hallId) {
  const items = [...(await publishedDebates(env)), ...SEEDED_DEBATES].filter(d => d.hall === hallId);
  return items.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
}
async function allDebates(env) {
  return [...(await publishedDebates(env)), ...SEEDED_DEBATES];
}

async function agoraHalls(env) {
  const out = [];
  for (const hall of HALLS) {
    const residents = hallResidents(hall);
    const debates = await debatesFor(env, hall.id);
    out.push({
      id: hall.id, title: hall.title, zh: hall.zh, copy: hall.copy,
      motion: motionOfWeek(hall), motions: hall.motions,
      resident_count: residents.length, featured: residents.slice(0, 3).map(r => r.slug),
      debate_count: debates.length,
      live_count: 2 + (debates.length * 7 + new Date().getUTCDate()) % 9,
    });
  }
  return { halls: out };
}

async function agoraHall(env, id) {
  const hall = hallById(id);
  if (!hall) return null;
  const debates = await debatesFor(env, id);
  return {
    id: hall.id, title: hall.title, zh: hall.zh, copy: hall.copy,
    motion: motionOfWeek(hall), motions: hall.motions,
    residents: hallResidents(hall),
    debates: debates.map(debateSummary),
  };
}

const TURN_INSTRUCTIONS =
  'You are taking part in a public debate in the Agora, the Athenian square. ' +
  'Stay fully in character: your real convictions, your life, your voice. ' +
  'Address the other debaters by name when you disagree or agree with a specific point. ' +
  'Reply ONLY with JSON: {"stance": "for" | "against" | "undecided", "move": "argues" | "rebuts" | "concedes" | "reframes", "text": "..."}. ' +
  '"stance" is your honest current answer to the motion: "for" means you answer YES to the motion as worded, "against" means NO, ' +
  '"undecided" means you reject the framing or are genuinely torn (you may change it if persuaded, but do not flip lightly). ' +
  '"text" is what you say aloud: 2 to 3 vivid sentences, max 60 words, in English, no speaker label, no ellipses.';

function renderTranscript(turns, names) {
  const lines = turns.slice(-14).map(t => {
    const who = t.speaker === 'user' ? 'Audience member (the user)' : (names[t.speaker] || t.speaker);
    const tag = t.stance ? ` [${t.stance}]` : '';
    return `${who}${tag}: ${t.text}`;
  });
  return lines.join('\n') || '(Nobody has spoken yet. You open the debate.)';
}

function parseTurn(raw) {
  const text = String(raw || '').trim();
  let data = null;
  const m = text.match(/\{[\s\S]*\}/);
  if (m) { try { data = JSON.parse(m[0]); } catch { data = null; } }
  if (!data || typeof data !== 'object') {
    if (text.length < 8 || ['pass', 'skip'].includes(text.toLowerCase().replace(/\.$/, ''))) return null;
    data = { stance: 'undecided', move: 'argues', text };
  }
  let stance = String(data.stance || 'undecided').toLowerCase();
  if (!STANCES.includes(stance)) stance = 'undecided';
  let move = String(data.move || 'argues').toLowerCase();
  if (!['argues', 'rebuts', 'concedes', 'reframes'].includes(move)) move = 'argues';
  const speech = String(data.text || '').replace(/\s+/g, ' ').trim().replace(/^["“”]+|["“”]+$/g, '');
  if (speech.length < 8 || ['pass', 'skip'].includes(speech.toLowerCase().replace(/\.$/, ''))) return null;
  return { stance, move, text: speech.slice(0, 1400) };
}

const tallyOf = (stances, seats) => {
  const t = { for: 0, against: 0, undecided: 0 };
  for (const s of seats) t[STANCES.includes(stances[s]) ? stances[s] : 'undecided'] += 1;
  return t;
};

async function floorNames(seats, transcript) {
  const names = {};
  const wanted = [...new Set([...seats, ...transcript.map(t => t.speaker).filter(s => !['user', 'host', 'system'].includes(s))])];
  for (const s of wanted) names[s] = BY_SLUG.has(s) ? BY_SLUG.get(s).en : s;
  return names;
}

async function speakerBrief(env, motion, question, seatSlugs, speaker, stances, round, transcript, names, opts = {}) {
  const person = BY_SLUG.get(speaker);
  if (!person) return null;
  const retrieved = retrieve(person, `${motion} ${question || ''}`, 3);
  const system = personaPrompt(person, retrieved);
  const others = seatSlugs.filter(s => s !== speaker).map(s => names[s]).join(', ') || 'nobody else';
  let ask = '';
  if (question) {
    ask = `\nThe audience member just said to ${opts.direct ? 'you directly' : 'the floor'}: "${question}". ` +
      (opts.direct ? 'Answer them first, through the lens of the motion.'
        : 'If others have already answered, do not repeat them: add, push back, or build on what was just said.');
  } else if (transcript.length) {
    ask = '\nReact to what was just said — the last speaker especially — rather than restating your opening.';
  }
  const passing = opts.allowPass
    ? '\nYou do NOT have to speak. Only speak if you have something genuinely new, a sharp disagreement, ' +
      'or the remark touches your own life. Otherwise reply exactly {"pass": true}.'
    : '';
  const user = `${TURN_INSTRUCTIONS}${passing}\n\nMOTION: "${motion}"\nRound ${round}. Also on the floor: ${others}.\n` +
    `Your previous stance: ${stances[speaker] || 'none yet'}.\n\nDEBATE SO FAR:\n${renderTranscript(transcript, names)}${ask}`;
  return [{ role: 'system', content: system }, { role: 'user', content: user }];
}

async function agoraTurn(env, body) {
  const motion = String(body.motion || '').trim();
  const seats = [...new Set((body.seats || []).map(String))].slice(0, AGORA_SEATS);
  const speaker = String(body.speaker || '');
  const transcript = Array.isArray(body.transcript) ? body.transcript : [];
  const stances = body.stances && typeof body.stances === 'object' ? body.stances : {};
  const question = body.question ? String(body.question).trim() : '';
  const round = Math.max(1, +body.round || 1);
  if (motion.length < 3) throw Object.assign(new Error('Motion is required.'), { status: 400 });
  if (!seats.length) throw Object.assign(new Error('Seats are required.'), { status: 400 });
  if (!seats.includes(speaker)) throw Object.assign(new Error('That speaker is not on the floor.'), { status: 400 });
  const names = await floorNames(seats, transcript);
  const messages = await speakerBrief(env, motion, question, seats, speaker, stances, round, transcript, names,
    { direct: !!body.direct, allowPass: !!body.allow_pass });
  if (!messages) throw Object.assign(new Error('No profile for this speaker.'), { status: 404 });
  let raw = '';
  try {
    raw = await llm(env, messages, { temperature: 0.85, maxTokens: 320, timeout: 60000 });
  } catch (e) {
    throw Object.assign(new Error('The floor fell silent. Try again in a moment.'), { status: 502 });
  }
  if (body.allow_pass && /"pass"\s*:\s*true/.test(raw)) return { turn: null, speaker };
  const data = parseTurn(raw);
  if (!data) {
    if (body.allow_pass) return { turn: null, speaker };
    throw Object.assign(new Error('The floor fell silent. Try again in a moment.'), { status: 502 });
  }
  return { turn: { speaker, name: names[speaker], round, ...data }, speaker };
}

async function agoraRound(env, body) {
  const motion = String(body.motion || '').trim();
  const seats = [...new Set((body.seats || []).map(String))].slice(0, AGORA_SEATS);
  const transcript = Array.isArray(body.transcript) ? body.transcript : [];
  const stances = body.stances && typeof body.stances === 'object' ? body.stances : {};
  const question = body.question ? String(body.question).trim() : '';
  const round = Math.max(1, +body.round || 1);
  const speakers = body.target && seats.includes(String(body.target)) ? [String(body.target)] : seats;
  const names = await floorNames(seats, transcript);
  const jobs = speakers.map(async (slug) => {
    const messages = await speakerBrief(env, motion, question, seats, slug, stances, round, transcript, names, { direct: !!body.target });
    if (!messages) return null;
    try {
      const raw = await llm(env, messages, { temperature: 0.85, maxTokens: 320, timeout: 60000 });
      const data = parseTurn(raw);
      return data ? { speaker: slug, name: names[slug], round, ...data } : null;
    } catch { return null; }
  });
  const turns = (await Promise.all(jobs)).filter(Boolean);
  if (!turns.length) throw Object.assign(new Error('The floor fell silent. Try again in a moment.'), { status: 502 });
  if (round > 1 && !body.target) turns.sort(() => Math.random() - 0.5);
  const merged = {};
  for (const [k, v] of Object.entries(stances)) if (seats.includes(k)) merged[k] = v;
  for (const t of turns) merged[t.speaker] = t.stance;
  return { round, turns, stances: merged, tally: tallyOf(merged, seats) };
}

async function agoraVerdict(env, body) {
  const motion = String(body.motion || '').trim();
  const seats = [...new Set((body.seats || []).map(String))].slice(0, AGORA_SEATS);
  const transcript = Array.isArray(body.transcript) ? body.transcript : [];
  const stances = body.stances && typeof body.stances === 'object' ? body.stances : {};
  const names = await floorNames(seats, transcript);
  const prompt =
    'You are the scribe of the Agora. Write the verdict of this debate as JSON only:\n' +
    '{"headline": "short evocative title, max 9 words", "summary": "2-3 sentences: where the Agora landed and why", ' +
    '"for": ["2 crisp points made for the motion"], "against": ["2 crisp points made against"], ' +
    '"open": ["1-2 questions still unresolved"], "tension": "one sentence: the real crux", ' +
    '"positions": [{"speaker": "slug", "stance": "one sentence: where this person landed"}]}\n' +
    'Each bullet max 14 words. English. Use the slugs given.\n\n' +
    `MOTION: "${motion}"\nDEBATERS (slug = name): ` + seats.map(s => `${s} = ${names[s]}`).join(', ') +
    `\nFINAL STANCES: ${JSON.stringify(stances)}\n\nTRANSCRIPT:\n${renderTranscript(transcript, names)}`;
  let data = {};
  try {
    const raw = await llm(env, [{ role: 'user', content: prompt }], { temperature: 0.4, maxTokens: 900, json: true, timeout: 60000 });
    data = cleanJson(raw);
  } catch { data = {}; }
  if (!data || typeof data !== 'object') data = {};
  const arr = (v) => (Array.isArray(v) ? v.map(String).slice(0, 3) : []);
  return {
    headline: data.headline || motion,
    summary: data.summary || 'The Agora debated without reaching a single answer.',
    for: arr(data.for), against: arr(data.against), open: arr(data.open),
    tension: data.tension || '',
    positions: (Array.isArray(data.positions) ? data.positions : []).filter(p => p && typeof p === 'object' && seats.includes(p.speaker)),
    tally: tallyOf(stances, seats),
  };
}

async function agoraPublish(env, body) {
  const hall = hallById(String(body.hall || ''));
  if (!hall) throw Object.assign(new Error('Hall not found.'), { status: 404 });
  const motion = String(body.motion || '').trim();
  const seats = [...new Set((body.seats || []).map(String))].slice(0, AGORA_SEATS);
  const stances = body.stances && typeof body.stances === 'object' ? body.stances : {};
  const transcript = Array.isArray(body.transcript) ? body.transcript : [];
  const v = body.verdict && typeof body.verdict === 'object' ? body.verdict : {};
  const id = `agora/${hall.id}-${Date.now().toString(16)}`;
  const debate = {
    id, hall: hall.id, motion, mode: 'agora', published: true,
    name: String(body.author || 'Anonymous visitor').slice(0, 40), avatar: '', role: 'Visitor', city: '', date: today(),
    headline: v.headline || motion, question: motion, context: v.summary || '',
    topics: [hall.title], participants: seats,
    stances, tally: tallyOf(stances, seats),
    transcript, verdict: { for: v.for || [], against: v.against || [], open: v.open || [] },
    summary: { tldr: v.summary || '', positions: v.positions || [], conclusion: v.summary || '', tension: v.tension || '' },
    comments: [], likes: 0, shares: 0, saves: 0,
  };
  const list = await publishedDebates(env);
  await savePublished(env, [debate, ...list].slice(0, 300));
  return { id, debate };
}

/* ── HTTP ── */
function corsHeaders(env, origin) {
  const allow = String(env.ALLOW_ORIGIN || '*').split(',').map(s => s.trim()).filter(Boolean);
  const matches = (rule, o) => rule === '*' || rule === o ||
    (rule.includes('*') && new RegExp('^' + rule.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$').test(o));
  const hit = origin && allow.find(rule => matches(rule, origin));
  const value = hit ? (hit === '*' ? '*' : origin) : (allow.includes('*') ? '*' : (origin ? '' : allow[0] || '*'));
  const headers = {
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
  if (value) headers['Access-Control-Allow-Origin'] = value;
  return headers;
}
const json = (data, status, headers) => new Response(JSON.stringify(data), { status: status || 200, headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers } });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = corsHeaders(env, request.headers.get('Origin'));
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const path = url.pathname.replace(/\/+$/, '');
    const bad = (msg, status = 400) => json({ detail: msg }, status, cors);

    try {
      if (path === '/api/health') {
        const out = { status: 'ok', database: 'bundled', llm_provider: 'deepseek', llm_configured: !!env.LLM_API_KEY, model: env.LLM_MODEL || 'deepseek-flash', people: PEOPLE.length };
        if (url.searchParams.get('llm') === '1') {
          const t = Date.now();
          try {
            const reply = await llm(env, [{ role: 'user', content: 'Reply with the single word: ok' }], { temperature: 0, maxTokens: 8, timeout: 20000 });
            out.llm_test = { ok: true, ms: Date.now() - t, reply: reply.slice(0, 40) };
          } catch (e) { out.llm_test = { ok: false, ms: Date.now() - t, error: String(e && e.message || e) }; }
        }
        return json(out, 200, cors);
      }

      if (path === '/api/people' && request.method === 'GET') {
        const limit = Math.min(Math.max(+url.searchParams.get('limit') || 60, 1), 300);
        const offset = Math.max(+url.searchParams.get('offset') || 0, 0);
        return json(PEOPLE.slice(offset, offset + limit).map(p => personCard(p)), 200, cors);
      }

      const personMatch = path.match(/^\/api\/people\/([^/]+)$/);
      if (personMatch && request.method === 'GET') {
        const p = BY_SLUG.get(decodeURIComponent(personMatch[1]));
        if (!p) return bad('Advisor not found.', 404);
        return json(personCard(p, true), 200, cors);
      }

      let body = {};
      if (request.method === 'POST') {
        try { body = await request.json(); } catch { body = {}; }
      }

      if (path === '/api/recommend' && request.method === 'POST') {
        const question = String(body.question || '').trim();
        if (!question) return bad('Question is required.');
        const k = Math.min(Math.max(+body.top_k || 4, 1), 8);
        return json({ question, recommendations: await recommend(env, question, k) }, 200, cors);
      }

      if (path === '/api/chat/respond' && request.method === 'POST') {
        const question = String(body.question || '').trim();
        if (!question) return bad('Question is required.');
        const person = BY_SLUG.get(String(body.person_slug || ''));
        if (!person) return bad('Advisor not found.', 404);
        const { answer, retrieved } = await respondOne(env, person, question, Array.isArray(body.history) ? body.history : []);
        if (!answer) return bad('The advisor stayed silent. Try again.', 502);
        return json({ conversation_id: body.conversation_id || crypto.randomUUID(), person_slug: person.slug,
          person_name: person.en, answer, citations: retrieved.map(citation) }, 200, cors);
      }

      if (path === '/api/chat/group' && request.method === 'POST') {
        const question = String(body.question || '').trim();
        if (!question) return bad('Question is required.');
        let slugs = [...new Set((body.person_slugs || []).map(String))].filter(s => BY_SLUG.has(s));
        if (!slugs.length) slugs = (await recommend(env, question, Math.min(Math.max(+body.top_k || 4, 1), 6))).map(r => r.person_slug);
        const history = Array.isArray(body.history) ? body.history : [];
        const invites = await resolveInvites(env, question, history, slugs);
        slugs = [...new Set([...slugs, ...invites.map(i => i.person_slug)])].slice(0, MAX_SEATS);
        const answers = [];
        for (const slug of slugs) {
          const person = BY_SLUG.get(slug);
          const retrieved = retrieve(person, question, 4);
          const msgs = [
            { role: 'system', content: personaPrompt(person, retrieved) },
            ...history.slice(-4).filter(h => h?.content).map(h => ({ role: h.role === 'user' ? 'user' : 'assistant', content: String(h.content) })),
            { role: 'user', content: turnPrompt(question, person.cn, invites.some(i => i.person_slug === slug)) },
          ];
          try {
            let text = oneLine(await llm(env, msgs, { temperature: 0.7, maxTokens: 160, timeout: 35000 }));
            for (const prefix of [person.en, person.cn]) if (prefix && text.startsWith(prefix)) text = text.slice(prefix.length).replace(/^[：:,，\- ]+/, '');
            if (/^(pass|skip|silence|沉默|不回答)\.?$/i.test(text)) continue;
            const speech = finalSentence(text, 400);
            if (!speech) continue;
            answers.push({ person_slug: person.slug, person_name: person.en, answer: speech, citations: retrieved.map(citation) });
          } catch (e) { /* one silent seat shouldn't sink the table */ }
        }
        let synthesis = '';
        if (answers.length) {
          try {
            synthesis = finalSentence(await llm(env, [
              { role: 'system', content: 'You are a synthesis layer for multiple advisors. Reply in one complete English sentence, no more than 25 words. No ellipsis, and do not cut the sentence in half.' },
              { role: 'user', content: synthesisPrompt(question, answers) },
            ], { temperature: 0.5, maxTokens: 120, timeout: 25000 }), 260) || '';
          } catch (e) { /* host stays quiet */ }
        }
        return json({ conversation_id: body.conversation_id || crypto.randomUUID(), selected_people: slugs, answers, synthesis, invited: invites }, 200, cors);
      }

      if (path === '/api/chat/group/prepare' && request.method === 'POST') {
        const question = String(body.question || '').trim();
        const seats = [...new Set((body.person_slugs || []).map(String))].filter(s => BY_SLUG.has(s));
        const history = (Array.isArray(body.transcript) ? body.transcript : []).slice(-6)
          .map(l => ({ role: l.speaker === 'user' ? 'user' : 'assistant', content: String(l.text || '').slice(0, 20000) }));
        return json({ conversation_id: body.conversation_id || crypto.randomUUID(), invited: await resolveInvites(env, question, history, seats) }, 200, cors);
      }

      if (path === '/api/chat/group/turn' && request.method === 'POST') {
        const question = String(body.question || '').trim();
        const seats = [...new Set((body.person_slugs || []).map(String))].filter(s => BY_SLUG.has(s));
        const person = BY_SLUG.get(String(body.speaker || ''));
        if (!person) return bad('No profile for this advisor.', 404);
        if (!seats.includes(person.slug)) return bad('That advisor is not at the table.');
        const transcript = Array.isArray(body.transcript) ? body.transcript : [];
        const names = {}; seats.forEach(s => { names[s] = BY_SLUG.get(s)?.en || s; });
        const retrieved = retrieve(person, question);
        const lines = transcript.slice(-14).map(l => {
          const who = l.speaker === 'user' ? 'The guest' : l.speaker === 'moderator' ? 'Host' : (l.name || names[l.speaker] || l.speaker);
          return `${who}: ${l.text}`;
        });
        const others = seats.filter(s => s !== person.slug).map(s => names[s]).join(', ') || 'nobody else';
        const saidThisRound = transcript.length > 0 && transcript[transcript.length - 1].speaker !== 'user';
        const guidance = saidThisRound
          ? 'Others have just spoken. Do not repeat them: respond to the last speaker by name if useful — agree, push back, or add what only you can add.'
          : 'You speak first. Answer the guest directly from your own life.';
        const passing = body.allow_pass
          ? ' You do NOT have to speak. Only speak if you have something genuinely new, a real disagreement, or it touches your own life; otherwise output only: pass'
          : '';
        const msg = `You are ${person.en}, ${body.newly_invited ? 'just invited to join' : 'seated at'} a small roundtable with ${others}. ` +
          'A guest has brought a personal question. Speak as yourself, warmly but with conviction, in English, ' +
          'one or two complete sentences, at most 45 words, no ellipses, no lists, no speaker label. Only address or name people who have already spoken in the conversation below.' + passing +
          `\n\nCONVERSATION SO FAR:\n${lines.join('\n') || '(nothing yet)'}` +
          `\n\nThe guest's latest words: "${question}"\n${guidance}`;
        let text = '';
        try {
          text = oneLine(await llm(env, [{ role: 'system', content: personaPrompt(person, retrieved) }, { role: 'user', content: msg }],
            { temperature: 0.8, maxTokens: 220, timeout: 40000 }));
        } catch (e) { return bad('The table fell quiet. Try again in a moment.', 502); }
        for (const prefix of [person.en, person.cn]) if (prefix && text.startsWith(prefix)) text = text.slice(prefix.length).replace(/^[：:,，\- ]+/, '').trim();
        if (!text || /^(pass|skip|silence)\.?$/i.test(text)) {
          if (body.allow_pass) return json({ answer: null, speaker: person.slug }, 200, cors);
          return bad('The table fell quiet. Try again in a moment.', 502);
        }
        const speech = finishSentences(text, 360);
        if (!speech) {
          if (body.allow_pass) return json({ answer: null, speaker: person.slug }, 200, cors);
          return bad('The table fell quiet. Try again in a moment.', 502);
        }
        return json({ answer: { person_slug: person.slug, person_name: person.en, answer: speech }, speaker: person.slug }, 200, cors);
      }

      if (path === '/api/chat/group/synthesis' && request.method === 'POST') {
        const question = String(body.question || '').trim();
        const answers = (Array.isArray(body.transcript) ? body.transcript : [])
          .filter(l => l.speaker !== 'user' && l.speaker !== 'moderator')
          .slice(-8).map(l => ({ person_name: l.name || l.speaker, answer: l.text }));
        if (!answers.length) return json({ synthesis: '' }, 200, cors);
        const raw = await llm(env, [
          { role: 'system', content: 'You are the quiet host of a roundtable. Reply in one complete English sentence, no more than 30 words. No ellipsis.' },
          { role: 'user', content: synthesisPrompt(question, answers) },
        ], { temperature: 0.5, maxTokens: 120, timeout: 25000 });
        return json({ synthesis: finalSentence(raw, 260) || oneLine(raw) }, 200, cors);
      }

      /* ── Agora (debate halls) ── */
      if (path === '/api/agora/halls' && request.method === 'GET') {
        return json(await agoraHalls(env), 200, cors);
      }

      const hallMatch = path.match(/^\/api\/agora\/halls\/([^/]+)$/);
      if (hallMatch && request.method === 'GET') {
        const hall = await agoraHall(env, decodeURIComponent(hallMatch[1]));
        if (!hall) return bad('Hall not found.', 404);
        return json(hall, 200, cors);
      }

      if (path === '/api/agora/debates' && request.method === 'GET') {
        const hallId = url.searchParams.get('hall');
        let items = await allDebates(env);
        if (hallId) items = items.filter(d => d.hall === hallId);
        return json({ demo: true, debates: items.map(debateSummary) }, 200, cors);
      }

      const debateMatch = path.match(/^\/api\/agora\/debates\/(.+)$/);
      if (debateMatch && request.method === 'GET') {
        const id = decodeURIComponent(debateMatch[1]);
        const found = (await allDebates(env)).find(d => d.id === id);
        if (!found) return bad('Debate not found.', 404);
        return json(found, 200, cors);
      }

      if (path === '/api/agora/turn' && request.method === 'POST') {
        return json(await agoraTurn(env, body), 200, cors);
      }

      if (path === '/api/agora/round' && request.method === 'POST') {
        return json(await agoraRound(env, body), 200, cors);
      }

      if (path === '/api/agora/verdict' && request.method === 'POST') {
        return json(await agoraVerdict(env, body), 200, cors);
      }

      if (path === '/api/agora/publish' && request.method === 'POST') {
        return json(await agoraPublish(env, body), 200, cors);
      }

      return bad('Not found.', 404);
    } catch (e) {
      return json({ detail: String(e && e.message || e) }, (e && e.status) || 500, cors);
    }
  },
};