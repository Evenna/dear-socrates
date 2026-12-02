"""Export the SQLite advisor DB into worker/src/data.js (for the Cloudflare Worker)."""
from __future__ import annotations

import json
import sqlite3
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DB = ROOT / 'backend' / 'data' / 'app.db'
OUT = ROOT / 'worker' / 'src' / 'data.js'

LIFE_TYPES = ('biography_extract', 'fact_profile', 'story_seed')


def parse(value, default):
    if value in (None, ''):
        return default
    try:
        return json.loads(value)
    except Exception:
        return default


def aliases(cn: str, en: str) -> list[str]:
    names = {cn, en, cn.replace('·', ''), en.replace('-', ' ')}
    for part in cn.split('·'):
        if len(part) >= 2:
            names.add(part)
    parts = en.replace('-', ' ').split()
    if parts:
        names.add(parts[-1])
    return [n for n in names if n and len(n) >= 2]


def main() -> None:
    con = sqlite3.connect(DB)
    con.row_factory = sqlite3.Row
    people = con.execute(
        'select id, slug, english_name, chinese_name, domain_category, ai_archetype, brief_intro, '
        'is_fictional, era_context from people order by slug'
    ).fetchall()
    profiles = {r['person_id']: r for r in con.execute('select * from persona_profiles')}
    chunks_by_person: dict[str, list[sqlite3.Row]] = {}
    for row in con.execute('select * from knowledge_chunks'):
        chunks_by_person.setdefault(row['person_id'], []).append(row)

    out = []
    life_blobs: dict[str, str] = {}
    for p in people:
        prof = profiles.get(p['id'])
        profile = {
            'identity': parse(prof['identity'] if prof else '', {}),
            'core_traits': parse(prof['core_traits'] if prof else '', []),
            'thinking_style': parse(prof['thinking_style'] if prof else '', {}),
            'speaking_style': parse(prof['speaking_style'] if prof else '', {}),
            'values': parse(prof['values'] if prof else '', []),
            'blind_spots': parse(prof['blind_spots'] if prof else '', []),
            'taboos': parse(prof['taboos'] if prof else '', []),
            'preferred_topics': parse(prof['preferred_topics'] if prof else '', []),
            'disallowed_claims': parse(prof['disallowed_claims'] if prof else '', []),
            'response_strategy': parse(prof['response_strategy'] if prof else '', {}),
            'prompt_contract': parse(prof['prompt_contract'] if prof else '', {}),
        }
        rows = chunks_by_person.get(p['id'], [])
        chunks = []
        life_parts = []
        for c in rows:
            content = c['content'] or ''
            chunks.append([
                c['chunk_type'], parse(c['title'], c['title'] or ''),
                c['source_name'] or '', round(c['source_priority'] or 0, 2),
                round(c['importance_score'] or 0, 3), parse(c['theme_tags'], []), content,
            ])
            if c['chunk_type'] in LIFE_TYPES:
                life_parts.append(content)
        blob = ' '.join(life_parts)
        life_blobs[p['slug']] = blob
        out.append({
            'slug': p['slug'], 'en': p['english_name'], 'cn': p['chinese_name'],
            'domain': p['domain_category'] or '', 'arch': p['ai_archetype'] or '',
            'brief': p['brief_intro'] or '', 'era': p['era_context'] or '',
            'fic': bool(p['is_fictional']), 'profile': profile, 'chunks': chunks,
            'life': ' '.join(blob.split())[:260],
        })

    # related people: scan each life blob for other advisors' names (both directions)
    name_to_slug = {p['cn']: p['slug'] for p in out}
    related: dict[str, list[str]] = {p['slug']: [] for p in out}
    for person in out:
        blob = life_blobs.get(person['slug'], '')
        for other in out:
            if other['slug'] == person['slug']:
                continue
            if any(a in blob for a in aliases(other['cn'], other['en'])):
                if other['cn'] not in related[person['slug']]:
                    related[person['slug']].append(other['cn'])
    for person in out:
        names = related[person['slug']][:3]
        for name in names:
            other = name_to_slug.get(name)
            if other and person['cn'] not in related[other]:
                related[other].append(person['cn'])
        person['related'] = ' / '.join(names)

    payload = json.dumps(out, ensure_ascii=False, separators=(',', ':'))
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text('export const PEOPLE=' + payload + ';\n', encoding='utf-8')
    print(f'{len(out)} people -> {OUT} ({OUT.stat().st_size/1024:.0f} KB)')


if __name__ == '__main__':
    main()