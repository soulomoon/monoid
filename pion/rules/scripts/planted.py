"""Replay each proof against a change to the corresponding Pion source."""

import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys

from check_lean import extract, ROOT


# 093ce4de50:rules/planted.sh changed 14 functions and two premises.
# Views adds a check for the cap on vault grants.
cases = [
    ("Role", "owners >= 2", "owners >= 1", "keeps_post"),
    ("History", "gone && next == prev", "false", "epoch_post"),
    ("Fork", "ha < hb", "ha <= hb", "ahead_eq_ok"),
    ("Role", "if own_found {", "if false {", "replaces_post"),
    ("Role", "if !live {\n    false", "if false {\n    false", "replaces_post"),
    ("Role", "if !theirs {", "if false {", "admission_post"),
    ("Role", "if !mine {", "if false {", "binds_post"),
    ("Role", "!lone", "true", "person_changes_post"),
    ("Role", "if !pinned {", "if false {", "person_admits_post"),
    ("Role", "    ever\n", "    true\n", "cert_device_post"),
    ("Role", "if !own {", "if false {", "device_signs_post"),
    ("Role", "if had_own {", "if false {", "own_post"),
    ("History", "  !was\n", "  true\n", "item_open_post"),
    ("Fork", "      b = i", "      b = b", "best_loop0_body_spec"),
    ("Views", "sr <= cap", "sr >= cap", "vault_allows_scope_spec"),
]


def replace_once(path, before, after):
    text = path.read_text()
    if text.count(before) != 1:
        sys.exit(f"Update the mutation for {before!r} in {path}")
    path.write_text(text.replace(before, after))


def reject(proof, theorem, env):
    source = proof.read_text().splitlines()
    start = next(i for i, line in enumerate(source, 1) if line.startswith("theorem " + theorem + " "))
    end = next((i for i, line in enumerate(source, 1) if i > start and line.startswith(("theorem ", "def ", "end "))), len(source)+1)
    result = subprocess.run(["lean", "--json", proof], text=True, stdout=subprocess.PIPE, env=env)
    errors = [d for d in map(json.loads, result.stdout.splitlines()) if d["severity"] == "error"]
    if result.returncode != 1 or not errors:
        sys.exit(f"{theorem} did not reject the mistake (exit {result.returncode})")
    for error in errors:
        text = error["data"]
        if re.search(r"timeout|heartbeats|recursion depth|out of memory|unexpected|unknown identifier|syntax", text, re.I):
            sys.exit(text)
    # Only accept the proof diagnostic observed at this theorem. A broken
    # import, parser error or resource limit must fail the whole test.
    expected = {
        "keeps_post": "'change' tactic failed, pattern",
        "ahead_eq_ok": "Not a definitional equality: the left-hand side",
        "best_loop0_body_spec": "omega could not prove the goal:",
        "vault_allows_scope_spec": "Type mismatch",
    }.get(theorem, "unsolved goals")
    first = errors[0]
    message = first["data"].splitlines()[0]
    print(first["pos"], message)
    if not start <= first["pos"]["line"] < end or message != expected:
        sys.exit(f"Expected {theorem} to fail with {expected!r}")
    print(f"Rejected by {theorem}", flush=True)


def plant(idx, module, before, after, theorem):
    d = Path.cwd() / f"case{idx}"
    src = d / "source"
    pkg = module.lower()
    if module == "Views":
        src = d / "client-core"
        d.mkdir()
        for name in ("base", "station", "rules", "plugin_sdk", "plugin_registry"):
            (d / name).symlink_to(ROOT / name)
        shutil.copytree(ROOT / "client-core", src, ignore=shutil.ignore_patterns("node_modules", ".git"))
        file = src / "packages/views/src/vault_crypto_view.pion"
    else:
        shutil.copytree(ROOT / "rules/packages" / pkg, src)
        file = src / "src" / f"{pkg}.pion"
    print(f"Changing {module}: {before!r} to {after!r}", flush=True)
    replace_once(file, before, after)
    extract(module, d, src)
    generated = d / module / "Funs.lean"
    if generated.read_bytes() == (Path(module) / "Funs.lean").read_bytes():
        sys.exit(f"{before} had no effect on extraction")
    for name in ("Types", "FunsExternal"):
        if (d / module / f"{name}.lean").read_bytes() != (Path(module) / f"{name}.lean").read_bytes():
            sys.exit(f"Mutation changed {module}.{name}")
        (d / module / f"{name}.olean").symlink_to(Path.cwd() / module / f"{name}.olean")
    env = dict(os.environ, LEAN_PATH=f"{d}:{os.environ['LEAN_PATH']}")
    subprocess.run(["lean", "-o", f"{module}/Funs.olean", f"{module}/Funs.lean"], cwd=d, env=env, check=True)
    name = "CoreInvariants" if module == "Views" else module
    proof = Path("RulesProofs") / f"{name}Proofs.lean"
    reject(proof, theorem, env)


for i, case in enumerate(cases):
    plant(i, *case)


# These were proof_require clauses in MoonBit. Drop exactly one premise
# from the Lean statement and replay the theorem with all the other inputs.
for theorem, premise, arguments in (
    ("chosen_in_any_part", "(winner : Chosen ws rs ts hs (part k))", "part k inside distinct"),
    ("beaten_never_chosen", "(beats : BeforeAt ws rs ts hs c.val.toNat x.val.toNat)", "c x inside"),
):
    source = Path("RulesProofs/ForkProofs.lean").read_text()
    signature = source.split("theorem " + theorem + " ", 1)[1].split(":= by", 1)[0]
    proof = Path("Weakened.lean")
    proof.write_text(f"""import RulesProofs.ForkProofs
open Aeneas Aeneas.Std Pion RulesProofs.ForkP
theorem weakened {signature} := by
  apply {theorem} ws rs ts hs {arguments}
""")
    replace_once(proof, premise, "")
    reject(proof, "weakened", os.environ)
    print(f"Rejected {theorem} without {premise}")
