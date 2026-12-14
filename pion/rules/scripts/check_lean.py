"""Check the extraction inventory and Lean's report for each rule theorem."""

import json
import os
from pathlib import Path
import re
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[2]
MODULES = ("Fork", "History", "Role", "Views")


def extract(module, out, source):
    cmd = [os.environ["PIONC"], "extract-lean", "--json", "--out", out]
    cmd += ["--pkg", "views"] if module == "Views" else []
    result = subprocess.run([*cmd, source], text=True, stdout=subprocess.PIPE)
    print(result.stdout, end="", flush=True)
    result.check_returncode()
    report = json.loads(result.stdout)
    pkg, = report["packages"]
    files = {f"{module}/{f}.lean" for f in ("Types", "Funs", "FunsExternal", "FunsExternal_Template")}
    if (report["ok"] is not True or pkg["lean_mod"] != module or pkg["name"] != module.lower()
            or pkg["externals"] != [] or pkg["funs"] < 1 or set(pkg["files"]) != files
            or not all((out / path).stat().st_size for path in files)):
        sys.exit(f"Invalid extraction for {module}")


def audit():
    proofs = Path("RulesProofs")
    expected = []
    for file in proofs.glob("*Proofs.lean"):
        source = file.read_text()
        namespace = re.search(r"^namespace (\S+)", source, re.M)[1]
        expected.extend(f"{namespace}.{name}" for name in re.findall(r"^theorem (\w+)", source, re.M))
    checks = re.findall(r"^#print axioms (\S+)", (proofs / "CheckAxioms.lean").read_text(), re.M)
    if len(set(checks)) < 94 or sorted(checks) != sorted(expected):
        sys.exit("CheckAxioms must list every public rule theorem exactly once")
    text = Path("axioms.out").read_text()
    reports = re.findall(r"'([^']+)'\s+(?:does not depend on any axioms|depends on axioms:\s*\[([^]]*)\])", text)
    if sorted(name for name, _ in reports) != sorted(checks):
        sys.exit("Incomplete or duplicate axiom report")
    for name, axioms in reports:
        bad = set(axioms.replace(",", " ").split()) - {"propext", "Classical.choice", "Quot.sound"}
        if bad:
            sys.exit(f"{name} uses {bad}")
    print(f"axioms: {len(checks)} theorems, standard axioms only")


if __name__ == "__main__":
    if sys.argv[1] == "extract":
        for module in MODULES:
            source = ROOT / "client-core" if module == "Views" else ROOT / "rules/packages" / module.lower()
            extract(module, Path.cwd(), source)
        for path in Path(".").glob("**/*.lean"):
            if re.search(r"\b(sorry|admit|bv_decide|native_decide|axiom)\b", path.read_text().replace("views.admit.", "")):
                sys.exit(f"Forbidden tactic or axiom in {path}")
    elif sys.argv[1] == "audit":
        audit()
    else:
        sys.exit("Expected extract or audit")
