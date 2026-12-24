#!/usr/bin/env python3
"""Собирает sw.js: список страниц и картинок для офлайн-режима.

Запускать после добавления новых тестов или картинок:
    python3 build-sw.py
Каждый запуск меняет версию кэша, поэтому телефоны курсантов подтянут обновление.
Картинки из img/<имя-страницы>/ скачиваются в фоне при открытии этой страницы.
"""
import hashlib, json, os, re, time

ROOT = os.path.dirname(os.path.abspath(__file__))
os.chdir(ROOT)

pages = sorted(f for f in os.listdir('.') if f.endswith('.html'))
for sub in sorted(os.listdir('.')):
    if os.path.isdir(sub) and not sub.startswith('.') and os.path.isfile(os.path.join(sub, 'index.html')):
        pages.append(sub + '/')
precache = ['./'] + ['./' + p for p in pages] + ['./offline.js', './manifest.webmanifest',
            './icons/icon-192.png', './icons/icon-512.png', './icons/icon-maskable-512.png', './icons/apple-touch-icon.png']
# Каталог для сборного экзамена: разделы и тесты в том же порядке, что на главной странице
HAVE = os.path.isdir('data/tests')          # исходники тестов рядом (после переноса их на сайте нет)
catalog, section = [], None
for m in re.finditer(r'<h2>(.*?)</h2>|href="(?:quiz|guess)\.html\?t=([a-z0-9-]+)"', open('index.html', encoding='utf-8').read()):
    if m.group(1):
        section = {'section': m.group(1), 'tests': []}; catalog.append(section)
    elif section is not None and os.path.isfile('data/tests/%s.json' % m.group(2)):
        t = json.load(open('data/tests/%s.json' % m.group(2), encoding='utf-8'))
        section['tests'].append({'id': t['id'], 'title': t['title'], 'format': t['format'], 'n': len(t['questions']),
                                 'img': sum(1 for q in t['questions'] if q.get('img'))})
catalog = [c for c in catalog if c['tests']]
if HAVE:
    with open('data/catalog.json', 'w', encoding='utf-8') as f:
        json.dump(catalog, f, ensure_ascii=False, indent=1)
    st = {'q': 0, 'src': 0, 'img': 0, 'none': []}
    for t in (json.load(open('data/tests/%s.json' % x['id'], encoding='utf-8')) for c in catalog for x in c['tests']):
        has = sum(1 for q in t['questions'] if q.get('s'))
        st['q'] += len(t['questions']); st['src'] += has; st['img'] += sum(1 for q in t['questions'] if q.get('img'))
        if not has and not re.search('Ответы|сверен|Эхограмм', t.get('footer') or ''): st['none'].append('«%s»' % t['title'])
    json.dump(st, open('data/stats.json', 'w', encoding='utf-8'), ensure_ascii=False)
    # что переносить в закрытое хранилище (без содержимого — только имена)
    files = ['%s/%s' % (k, f) for k, d in (('tests', 'data/tests'), ('cases', 'data/cases'), ('guides', 'guides'))
             for f in sorted(os.listdir(d)) if f.endswith(('.json', '.pdf'))]
    json.dump(files, open('data/materials.json', 'w', encoding='utf-8'), indent=1)
precache += ['./data/catalog.json', './data/stats.json']

# Единый движок тестов и банк вопросов
precache += sorted('./' + os.path.join(d, f).replace(os.sep, '/') for d, _, fs in os.walk('engine') for f in fs if not f.endswith('.txt'))
# тесты, задачи и руководства — в закрытом хранилище, в общий офлайн-список не входят

img_map = {}
if os.path.isdir('img'):
    for folder in sorted(os.listdir('img')):
        path = os.path.join('img', folder)
        if os.path.isdir(path):
            img_map[folder] = ['./img/%s/%s' % (folder, f) for f in sorted(os.listdir(path)) if not f.startswith('.')]

guides = {f: hashlib.sha256(open('guides/' + f, 'rb').read()).hexdigest()[:10] for f in (sorted(os.listdir('guides')) if os.path.isdir('guides') else []) if f.endswith('.pdf')}

tpl = open('sw.template.js', encoding='utf-8').read()
out = (tpl.replace('__VERSION__', time.strftime('%Y%m%d-%H%M%S'))
          .replace('__PRECACHE__', json.dumps(precache, ensure_ascii=False, indent=1))
          .replace('__GUIDES__', json.dumps(guides, ensure_ascii=False, indent=1))
          .replace('__IMGMAP__', json.dumps(img_map, ensure_ascii=False, indent=1)))
open('sw.js', 'w', encoding='utf-8').write(out)
print('sw.js: %d страниц, %d папок с картинками (%d файлов)' % (len(pages), len(img_map), sum(map(len, img_map.values()))))
