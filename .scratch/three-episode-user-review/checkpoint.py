import hashlib, json, shutil
from pathlib import Path

root = Path(__file__).resolve().parents[2]
checkpoint = root / 'artifacts/full-chain-window-qa/rollback/051-three-episode-feedback'
checkpoint.mkdir(parents=True, exist_ok=False)
files = [p for folder in ['src/server/screenplay-pipeline', 'src/ui/features/workbench', 'engine/assets/剧本资产分析', '.scratch/three-episode-user-review'] for p in (root / folder).rglob('*') if p.is_file()]
files += [root / 'src/server/software-workspace/screenplay-prompts-initialization.mjs']
manifest = {}
for p in files:
    relative = p.relative_to(root).as_posix()
    target = checkpoint / 'before' / relative
    target.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(p, target)
    manifest[relative] = hashlib.sha256(p.read_bytes()).hexdigest()
project = root / 'artifacts/release/KA-Asset-Batch-2.0.0-clean-050/workspace/projects/3-bd550778a59c'
protected = {p.relative_to(root).as_posix(): hashlib.sha256(p.read_bytes()).hexdigest() for p in project.rglob('*') if p.is_file()}
(checkpoint / 'checkpoint.json').write_text(json.dumps({'before':manifest, 'protected':protected},ensure_ascii=False,indent=2),encoding='utf-8')
print(json.dumps({'checkpoint':str(checkpoint),'sourceFiles':len(files),'protectedFiles':len(protected)}))
