#!/usr/bin/env python3
"""Tests of check-shell-syntax.py: what macOS's bash 3.2 cannot parse is refused, what it can is let through, and
pion/app/scripts as it is passes.

  python3 pion/app/scripts/test_check_shell_syntax.py
"""

from __future__ import annotations

import importlib.util
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location("check_shell_syntax", HERE / "check-shell-syntax.py")
css = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(css)


def whats(text: str) -> list[str]:
    return [what for _, what in css.check_text(text)]


class HeredocInSubstitution(unittest.TestCase):
    def test_link_stillfail_regression_is_refused(self) -> None:
        # (the shape that stopped a macOS release: a Python heredoc inside $( ), its body with a lone quote)
        src = "#!/bin/bash\nout=\"$(python3 - <<'PY'\nprint('hi')\nPY\n)\"\n"
        self.assertEqual(css.check_text(src), [(2, css.HEREDOC_IN_SUBST)])
        src = "#!/bin/bash\nSYS=\"$(\"$PY\" - \"$A\" << 'PY' | tr -d '\\r'\nprint(\"it's\")\nPY\n)\"\n"
        self.assertEqual(whats(src), [css.HEREDOC_IN_SUBST])

    def test_every_heredoc_form_in_a_substitution_is_refused(self) -> None:
        for op in ("<<EOF", "<<'EOF'", '<<"EOF"', "<<-EOF", "<< EOF", "<<\\EOF"):
            src = f"#!/bin/sh\nx=$(cat {op}\na\nEOF\n)\n"
            self.assertEqual(whats(src), [css.HEREDOC_IN_SUBST], msg=op)
        self.assertEqual(whats("#!/bin/sh\nx=`cat <<EOF\na\nEOF\n`\n"), [css.HEREDOC_IN_SUBST])
        self.assertEqual(whats("#!/bin/sh\nx=\"a $(cat <<EOF\nb\nEOF\n)\"\n"), [css.HEREDOC_IN_SUBST])

    def test_heredoc_outside_a_substitution_passes(self) -> None:
        src = (
            "#!/bin/bash\nset -eu\ntmp=$(mktemp)\n"
            "python3 - \"$tmp\" <<'PY' > \"$tmp.out\"\nprint(\"$(not a substitution) it's ) (\")\nPY\n"
            "out=\"$(cat \"$tmp.out\")\"\n"
            "cat <<-EOF\n\t$(date) ${HOME}\n\tEOF\n"
            "f() {\n  cat <<EOF >&2\nusage: $(basename \"$0\")\nEOF\n}\n"
        )
        self.assertEqual(css.check_text(src), [])

    def test_what_only_looks_like_a_heredoc_passes(self) -> None:
        src = (
            "#!/bin/bash\n"
            "x=$(( 1 << 3 ))\n"
            "(( y = x << 2 ))\n"
            "z=$(tr a b <<< \"$x\")\n"
            "w=$(echo '<<EOF')\n"
            "v=$(echo \"<<EOF\") # $(cat <<EOF\n"
            "u=$(printf '%s\\n' \"$(echo a)\" | sed 's/)//')\n"
        )
        self.assertEqual(css.check_text(src), [])


class Bash4Syntax(unittest.TestCase):
    def test_bash4_forms_are_refused(self) -> None:
        for line in (
            "declare -A m",
            "local -A seen=()",
            "typeset -n ref=x",
            "declare -g X=1",
            "mapfile -t lines < f",
            "readarray lines < f",
            "coproc cat",
            "make |& tee log",
            "echo hi &>> log",
            'echo "${x,,}"',
            'echo "${x^^}"',
            "echo ${x^}",
            'echo "${arr[0],,}"',
            'echo "${x@Q}"',
            "[[ -v HOME ]] && echo set",
            "wait -n",
            "exec {fd}> log",
            'echo "${a[-1]}"',
            "shopt -s globstar",
            "echo $EPOCHSECONDS",
        ):
            with self.subTest(line=line):
                self.assertEqual(len(whats(f"#!/bin/bash\n{line}\n")), 1, msg=line)
        src = "#!/bin/bash\ncase $x in\n  a) echo a ;&\n  b) echo b ;;&\nesac\n"
        self.assertEqual(len(whats(src)), 2)

    def test_bash32_forms_pass(self) -> None:
        src = (
            "#!/bin/bash\nset -euo pipefail\n"
            "declare -a xs=(a b)\nlocal -r y=1 2>/dev/null || true\nreadonly Z=1\n"
            "xs+=(c)\necho \"${xs[@]}\" \"${#xs[@]}\" \"${x:-d}\" \"${x#a}\" \"${x%%,*}\" \"${x/a/b}\" \"${!x}\"\n"
            "echo \"${x: -1}\" \"${x:0:2}\"\n"
            "cmd > log 2>&1 && other 2>&1 | tee -a log\n"
            "[[ $x == a* ]] && [ -n \"${y+set}\" ]\n"
            "IFS=, read -r -a parts <<< \"$x\"\n"
            "case $x in a) : ;; esac\n"
            "wait \"$pid\"\n"
            "{ echo a; } > log\n"
            "echo ${HOME}>log\n"
            "printf -v out '%s' x\n"
        )
        self.assertEqual(css.check_text(src), [])

    def test_comments_strings_and_heredoc_bodies_are_not_read(self) -> None:
        src = (
            "#!/bin/bash\n"
            "# declare -A m; mapfile x; ${x,,}\n"
            "echo '${x,,} |& declare -A'\n"
            "echo hi # wait -n\n"
            "cat <<'EOF'\ndeclare -A m\n${x^^}\nEOF\n"
        )
        self.assertEqual(css.check_text(src), [])


class Files(unittest.TestCase):
    def test_shell_of(self) -> None:
        self.assertEqual(css.shell_of("#!/bin/sh\n"), "sh")
        self.assertEqual(css.shell_of("#!/usr/bin/env sh\n"), "sh")
        self.assertEqual(css.shell_of("#!/bin/bash\n"), "bash")
        self.assertEqual(css.shell_of("#!/usr/bin/env bash\n"), "bash")
        self.assertEqual(css.shell_of("# sourced by build scripts\n"), "bash")

    def test_cli_refuses_and_passes_files(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            (root / "good.sh").write_text("#!/bin/sh\nset -eu\necho ok\n")
            r = subprocess.run([sys.executable, str(HERE / "check-shell-syntax.py"), "--root", d], capture_output=True, text=True)
            self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
            (root / "bad.sh").write_text("#!/bin/bash\nout=\"$(python3 - <<'PY'\nprint('hi')\nPY\n)\"\n")
            (root / "broken.sh").write_text("#!/bin/sh\nif then\n")
            r = subprocess.run([sys.executable, str(HERE / "check-shell-syntax.py"), "--root", d], capture_output=True, text=True)
            self.assertEqual(r.returncode, 1)
            self.assertIn("bad.sh:2: heredoc inside a command substitution", r.stdout)
            self.assertIn("broken.sh: sh -n failed", r.stdout)
            r = subprocess.run([sys.executable, str(HERE / "check-shell-syntax.py"), str(root / "good.sh")], capture_output=True, text=True)
            self.assertEqual(r.returncode, 0, r.stdout + r.stderr)

    def test_repository_scripts_pass(self) -> None:
        paths = sorted(HERE.glob("*.sh"))
        self.assertTrue(paths)
        errs = [e for p in paths for e in css.check_file(p)]
        self.assertEqual(errs, [])


if __name__ == "__main__":
    unittest.main()
