# Рев’ю Фази 8 цілком')

**Вердикт (2026-12-28):** НЕ ЗАКРИТА. Виправлення - `phase-8/03-stop-safety`.
        if i>=0 and 'Не перевірено' in x[i:]: cands.append(x[i:])
    elif isinstance(x,dict): [walk(v) for v in x.values()]
    elif isinstance(x,list): [walk(v) for v in x]
for p in files:
    if not os.path.exists(p): continue
    for l in open(p,encoding='utf-8',errors='ignore'):
        if 'r8-probes' not in l: continue
        try: walk(json.loads(l))
        except Exception: pass
print(len(files),len(cands),[len(c) for c in cands][:6])
t=min(cands,key=len)
ls=t.split('
