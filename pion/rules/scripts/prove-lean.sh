#!/bin/sh
# Check the exact Pion sources used by the native and Wasm builds.
set -eu
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
RULES_DIR=$(dirname "$SCRIPT_DIR")
REPO_ROOT=$(cd "$RULES_DIR/../.." && pwd)
PROOFS_DIR="$RULES_DIR/proofs"
export CI=true LEAN_NUM_THREADS="${LEAN_NUM_THREADS:-4}"
unset LEAN_PATH LEAN_SRC_PATH LEAN_SYSROOT LAKE_HOME
unset PIONC PION_QBE PION_RT_DIR PION_RT_LIB PION_TOOLCHAIN_FILE PION_TOOLCHAIN_DIR
envs=$(sh "$REPO_ROOT/pion/station/scripts/ensure-pionc.sh" --print-env)
eval "$envs"
test "$PION_BUILD_SHA" = "$(cat "$REPO_ROOT/pion/station/TOOLCHAIN")"
echo "Pion $PION_BUILD_SHA"

CACHE=${RULES_LEAN_CACHE:-"$PROOFS_DIR/.deps"}
key=$(bash "$SCRIPT_DIR/prepare-lean.sh" --key)
bash "$SCRIPT_DIR/prepare-lean.sh"
CACHE=$(cd "$CACHE/$key" && pwd)
export PATH="$CACHE/bin:$PATH"
WORK_DIR=$(mktemp -d)
trap 'rm -rf "$WORK_DIR"' EXIT
cd "$WORK_DIR"
cp "$PROOFS_DIR"/PionLean.lean "$PROOFS_DIR"/Eval.lean .
for d in PionLean RulesProofs; do
  mkdir "$d"
  cp "$PROOFS_DIR/$d"/*.lean "$d/"
done
# Every local module must come from this run, including the Pion model.
export LEAN_PATH="$PWD:$CACHE/upstream"
python3 "$SCRIPT_DIR/check_lean.py" extract
compile() {
  echo "Checking $1"
  if ! lean -o "$1.olean" "$1.lean" >build.log 2>&1 || grep -q 'declaration uses .sorry' build.log; then
    cat build.log >&2
    exit 1
  fi
}
for m in PionLean/Basic PionLean/Lemmas PionLean RulesProofs/Common; do compile "$m"; done
for m in Fork History Role Views; do
  for f in Types FunsExternal FunsExternal_Template Funs; do compile "$m/$f"; done
done
for m in RulesProofs/*Proofs.lean; do compile "${m%.lean}"; done
lean RulesProofs/CheckAxioms.lean > axioms.out
cat axioms.out
python3 "$SCRIPT_DIR/check_lean.py" audit

# Reuse the views workspace and its lock, including all transitive dependencies.
RUNNER_DIR="$WORK_DIR/native_runner"
mkdir -p "$RUNNER_DIR/src"
core="$REPO_ROOT/pion/client-core"
cp "$core/pion.lock" "$RUNNER_DIR/"
{
  printf '[workspace]\nmembers = ["."]\n'
  sed -n '/^\[workspace.dependencies\]/,$p' "$core/pion.toml" | sed "s|path = \"|path = \"$core/|g"
} > "$RUNNER_DIR/pion.toml"
cat >> "$RUNNER_DIR/pion.toml" <<'EOF'
[package]
name = "rules_diff_runner"
version = "0.1.0"

[dependencies]
fork = { workspace = true }
history = { workspace = true }
role = { workspace = true }
views = { workspace = true }
EOF

cat > "$RUNNER_DIR/src/main.pion" <<'EOF'
import "fork"
import "history"
import "role"
import "views"

fn fmt_bool(b : Bool) -> String {
  if b { "true" } else { "false" }
}

fn fmt_opt_str(o : Option[String]) -> String {
  match o {
    Some(s) => "some(" + s + ")"
    None => "none"
  }
}

fn fmt_role(r : role::Role) -> String {
  match r {
    role::Role::Viewer => "Viewer"
    role::Role::Member => "Member"
    role::Role::Admin => "Admin"
    role::Role::Owner => "Owner"
  }
}

fn fmt_adm(a : role::Admission) -> String {
  match a {
    role::Admission::Admitted => "Admitted"
    role::Admission::Unknown => "Unknown"
    role::Admission::Others => "Others"
    role::Admission::RanOut => "RanOut"
    role::Admission::NoMember => "NoMember"
  }
}

fn fmt_ranges(rs : Array[views::ByteRange]) -> String {
  let mut s = "["
  for i in 0..<rs.length() {
    if i > 0 {
      s = s + ","
    }
    s = s + "[" + rs[i].start.to_string() + "," + rs[i].end.to_string() + ")"
  }
  s + "]"
}

fn main(w : World) -> Unit {
  io_println(w, "fork.ahead.1=" + fmt_bool(fork::ahead(5, false, 10, 2, 3, true, 1, 0)))
  io_println(w, "fork.ahead.2=" + fmt_bool(fork::ahead(5, true, 10, 2, 5, false, 1, 0)))
  io_println(w, "fork.ahead.3=" + fmt_bool(fork::ahead(5, false, 1, 9, 5, false, 2, 0)))
  io_println(w, "fork.ahead.4=" + fmt_bool(fork::ahead(5, false, 1, 2, 5, false, 1, 2)))
  io_println(w, "fork.best.1=" + fork::best([1, 3, 3, 2], [false, false, true, true], [0, 0, 5, 0], [0, 1, 2, 3]).to_string())
  io_println(w, "fork.best.2=" + fork::best([2, 2, 2], [false, false, false], [4, 1, 1], [9, 7, 3]).to_string())

  io_println(w, "history.follows.1=" + fmt_bool(history::follows(false, 5.to_int64(), 6.to_int64())))
  io_println(w, "history.follows.2=" + fmt_bool(history::follows(false, 5.to_int64(), 7.to_int64())))
  io_println(w, "history.follows.3=" + fmt_bool(history::follows(true, 5.to_int64(), 9.to_int64())))
  io_println(w, "history.epoch.1=" + fmt_bool(history::epoch_ok(true, 3.to_int64(), 3.to_int64())))
  io_println(w, "history.epoch.2=" + fmt_bool(history::epoch_ok(true, 3.to_int64(), 4.to_int64())))
  io_println(w, "history.deletion.1=" + fmt_bool(history::deletion_ok(true, false)))
  io_println(w, "history.deletion.2=" + fmt_bool(history::deletion_ok(true, true)))
  io_println(w, "history.item_epoch.1=" + fmt_bool(history::item_epoch_ok(false, false, 2.to_int64(), 3.to_int64())))
  io_println(w, "history.item_epoch.2=" + fmt_bool(history::item_epoch_ok(false, true, 2.to_int64(), 3.to_int64())))
  io_println(w, "history.unexpired.1=" + fmt_bool(history::unexpired(true, 10.to_int64(), 10.to_int64())))
  io_println(w, "history.unexpired.2=" + fmt_bool(history::unexpired(true, 11.to_int64(), 10.to_int64())))
  io_println(w, "history.supersedes.1=" + fmt_bool(history::supersedes(2.to_int64(), false, 1.to_int64(), 2.to_int64(), true, 9.to_int64(), 1)))
  io_println(w, "history.supersedes.2=" + fmt_bool(history::supersedes(2.to_int64(), true, 1.to_int64(), 2.to_int64(), false, 9.to_int64(), -1)))
  io_println(w, "history.item_open.1=" + fmt_bool(history::item_open(true)))

  io_println(w, "role.lower.1=" + fmt_role(role::lower(role::Role::Owner, role::Role::Admin)))
  io_println(w, "role.may.1=" + fmt_bool(role::may(role::Role::Admin, role::Change::MemberSet(false, true))))
  io_println(w, "role.may.2=" + fmt_bool(role::may(role::Role::Owner, role::Change::MemberSet(false, true))))
  io_println(w, "role.own.1=" + fmt_bool(role::own_device(false, false, role::Role::Owner, true)))
  io_println(w, "role.own.2=" + fmt_bool(role::own_device(false, false, role::Role::Admin, false)))
  io_println(w, "role.keeps.1=" + fmt_bool(role::keeps_owner(1, true, false)))
  io_println(w, "role.keeps.2=" + fmt_bool(role::keeps_owner(2, true, false)))
  io_println(w, "role.admission.1=" + fmt_adm(role::admission(true, true, true, true)))
  io_println(w, "role.admission.2=" + fmt_adm(role::admission(true, false, true, true)))
  io_println(w, "role.person_admits.1=" + fmt_bool(role::person_admits(true, true, true)))

  io_println(w, "views.admit.1=" + fmt_opt_str(views::admit_member_role(None, "owner")))
  io_println(w, "views.admit.2=" + fmt_opt_str(views::admit_member_role(Some("admin"), "member")))
  io_println(w, "views.admit_actor.1=" + fmt_opt_str(views::admit_member_role_by_actor("admin", Some("owner"), None, "owner")))
  io_println(w, "views.admit_actor.2=" + fmt_opt_str(views::admit_member_role_by_actor("member", Some("viewer"), None, "viewer")))
  io_println(w, "views.admit_actor.3=" + fmt_opt_str(views::admit_member_role_by_actor("owner", Some("admin"), None, "owner")))
  io_println(w, "views.vault_scope.1=" + fmt_bool(views::vault_allows_scope(Some("once"), "hour")))
  io_println(w, "views.vault_scope.2=" + fmt_bool(views::vault_allows_scope(Some("hour"), "hour")))
  io_println(w, "views.vault_scope.3=" + fmt_bool(views::vault_allows_scope(None, "chat")))
  let sample : Array[views::ByteRange] = [
    views::ByteRange::new(10.to_int64(), 20.to_int64()),
    views::ByteRange::new(5.to_int64(), 5.to_int64()),
    views::ByteRange::new(0.to_int64(), 8.to_int64()),
    views::ByteRange::new(8.to_int64(), 12.to_int64()),
    views::ByteRange::new(25.to_int64(), 30.to_int64()),
  ]
  io_println(w, "views.merge.1=" + fmt_ranges(views::merge_ranges(sample)))
  io_println(w, "views.missing.1=" + fmt_ranges(views::missing_ranges(views::ByteRange::new(0.to_int64(), 35.to_int64()), sample)))
}
EOF

"$PIONC" build -o "$WORK_DIR/native_runner_bin" "$RUNNER_DIR"
"$WORK_DIR/native_runner_bin" > native.out
lean Eval.lean > lean.out
diff -u native.out lean.out
test "$(cut -d= -f1 native.out | sort -u | wc -l)" -eq 40
echo "differential: 40 cases, diff -u exit 0"
python3 -B "$SCRIPT_DIR/planted.py"
echo "PASS: prove-lean"
