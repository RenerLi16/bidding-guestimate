"""Stamp a version on every link between the site's own files, so browsers fetch fresh copies after a push.
Run before committing:  python3 tools/bump_version.py      (uses the current time as the version)"""
import re, time, pathlib
root = pathlib.Path(__file__).resolve().parent.parent
v = time.strftime('%Y%m%d%H%M')
pat = re.compile(r"""((?:from\s+|import\s*\(\s*|new URL\(\s*|src=|href=)["'](?:\./|js/|css/|vendor/)[\w./-]+?\.(?:js|css))(?:\?v=\w+)?(["'])""")
for f in [root / 'index.html', *sorted((root / 'js').glob('*.js'))]:
    s = f.read_text(encoding='utf-8')
    t = pat.sub(lambda m: f'{m.group(1)}?v={v}{m.group(2)}', s)
    if t != s: f.write_text(t, encoding='utf-8'); print('stamped', f.relative_to(root))
print('version', v)
