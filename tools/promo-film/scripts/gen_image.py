"""Run one Codex image generation: assets/gen/<name>.prompt.md with reference images attached.

    python scripts/gen_image.py yuri claude_idle claude_redhot gpt_idle gpt_redhot

Works in assets/gen/<name>/ (refs are copied in so Codex can open them too) and logs to codex.log.
"""
import shutil
import subprocess
import sys
from pathlib import Path

here = Path(__file__).resolve().parent.parent
name = sys.argv[1]
refs = sys.argv[2:]
work = here / "assets" / "gen" / name
work.mkdir(parents=True, exist_ok=True)
prompt = (here / "assets" / "gen" / f"{name}.prompt.md").read_text(encoding="utf8")
# The desktop app ships a newer CLI than ~/.local/bin/codex (which does not know gpt-6.3-astra).
CODEX = r"C:\Program Files\WindowsApps\OpenAI.Codex_26.1209.2770.0_x64__2p2nqsd0c76g0\app\resources\codex.exe"
args = [
    CODEX, "exec",
    "-m", "gpt-6.3-astra",
    "-c", 'model_reasoning_effort="medium"',
    "-c", "features.network_proxy=false",
    "-s", "workspace-write",
    "--skip-git-repo-check",
    "-C", str(work),
]
for ref in refs:
    src = here / "assets" / "refs" / f"{ref}.png"
    shutil.copy(src, work / src.name)
    args += ["-i", str(work / src.name)]
args.append("-")
with open(work / "codex.log", "w", encoding="utf8") as log:
    proc = subprocess.run(args, input=prompt, text=True, encoding="utf8", stdout=log, stderr=subprocess.STDOUT)
print(name, "exit", proc.returncode, "->", [p.name for p in work.iterdir() if p.suffix == ".png" and not p.name.startswith(("claude_", "gpt_", "gemini_"))])
