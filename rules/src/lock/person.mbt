// A person's own lock: a chain of the keys their app devices sign with, written only by a device
// on it, the one thing a workspace's list and a phone's grant go back to. What station, cloud and devices all decide it
// by; what takes keys is the caller's (`Crypto`), as for the workspace's lock. Beside its app devices it holds their web
// devices (`web`, `web.remove`: an id that signs nothing, for 31 days at most) and the commitments of the workspaces
// they speak for (`ws {t, h}`: a tag and a body's hash, the body kept apart by its workspace alone, `body.mbt`), as
// station/test/lock-roster4-model.ts has them (D1, D2; 2026-11-13).

///|
pub(all) struct PersonDevice {
  key : String
  id : String
  label : String
  /// The key the device signs a workspace's things with, unasked (a vault's versions, items and box certificates; a
  /// workspace chain's entries): the last its entries on this log said for it, none where that said none or one that
  /// is no ed25519 key id (never a refusal: a log folds as it did before this was read). Never the log's own `key`,
  /// which is sealed for its person's presence and signs this log alone (the lead, 2026-11-13).
  sign_key : String?
  /// Every `sign_key` its entries said for it while it is on the log, in the order first said: a box certificate an
  /// earlier one signed still counts where the vault's rules take any it had (vault.mbt `cert_ok`'s `ever`), as a
  /// workspace chain keeps them (lock.mbt `add`). Begun anew where an entry gives the key another device id.
  sign_keys : Array[String]
}

///|
/// A web device on a person's lock: its id (a base key, signing nothing), the `at` of the entry that put it on and
/// when it runs out. Whether it counts now is the keeper's clock's (`state4`).
pub(all) struct PersonWeb {
  id : String
  label : String
  at : Double
  exp : Double
}

///|
/// A prior personal-lock root superseded for a workspace recovery tag (`t`) by this chain's 24-word recovery key.
pub(all) struct PersonSucceed {
  root : String
  at : Double
}

///|
pub(all) struct Person {
  sub : String
  genesis : String
  head : String
  seq : Double
  devices : Map[String, PersonDevice]
  webs : Map[String, PersonWeb]
  /// Per-workspace-tag (`t`, 64-hex) immutable 24-word recovery signing key (`ed25519:...`).
  recovery_pubs : Map[String, String]
  /// Per-workspace-tag (`t`, 64-hex) prior personal-lock genesis hashes cryptographically superseded by this chain.
  recovery_succeeds : Map[String, Array[PersonSucceed]]
  /// The web pages this log took off (`web.remove`) and has not put on again since, by id: a copy of one a workspace's
  /// chain still names counts there no more (`linear.mbt`).
  removed_webs : Map[String, Unit]
}

let person_recovery_pub_tag : String = "stillfail-person-recovery-pub/1"
let person_recovery_succeed_tag : String = "stillfail-person-succeed/1"
let max_recovery_tags : Int = 64
let max_recovery_succeeds : Int = 16

fn recovery_pub_digest(sub : String, t : String, genesis : String, pub_key : String, c : &Crypto) -> String {
  let obj = Json::object(Map([
    ("genesis", Json::string(genesis)),
    ("pub", Json::string(pub_key)),
    ("sub", Json::string(sub)),
    ("t", Json::string(t)),
    ("v", Json::number(1.0)),
  ]))
  let text = @form.canonical(obj) catch { _ => "" }
  c.sha256_hex(text)
}

fn recovery_succeed_digest(sub : String, t : String, root : String, genesis : String, c : &Crypto) -> String {
  let obj = Json::object(Map([
    ("genesis", Json::string(genesis)),
    ("root", Json::string(root)),
    ("sub", Json::string(sub)),
    ("t", Json::string(t)),
    ("v", Json::number(1.0)),
  ]))
  let text = @form.canonical(obj) catch { _ => "" }
  c.sha256_hex(text)
}

fn obj_keys(v : Json?) -> Array[String]? {
  match v {
    Some(Object(m)) => Some(m.keys().collect())
    _ => None
  }
}

fn keys_exact(keys : Array[String], want : Array[String]) -> Bool {
  keys.length() == want.length() && want.iter().all(fn(k) { keys.contains(k) })
}

///|
/// A lock's name in its entries: an entry of one person's lock is no one else's, nor a workspace's.
pub fn person_ws(sub : String) -> String {
  "person:" + sub
}

///|
fn person_device(v : Json?, c : &Crypto) -> PersonDevice raise LockError {
  guard text_of(field(v, "key")) is Some(key) && text_of(field(v, "id")) is Some(id) && text_of(field(v, "label")) is Some(label) else {
    raise Refused("a person's device is {key, id, label}")
  }
  guard key.has_prefix("ed25519:") && c.valid_key_id(key) && is_hex32(id) else {
    raise Refused("a person's device signs with an ed25519 key, and goes by its base key")
  }
  let sign_key = match text_of(field(v, "sign_key")) {
    Some(k) if k.has_prefix("ed25519:") && c.valid_key_id(k) => Some(k)
    _ => None
  }
  { key, id, label, sign_key, sign_keys: sign_key.map(fn(k) { [k] }).unwrap_or([]) }
}

///|
/// What a person's chain says, each entry checked: signed by a device on it then, following the last. Raises why not.
pub fn fold_person(entries : Array[Json], sub : String, c : &Crypto) -> Person raise LockError {
  if entries.length() == 0 {
    raise Refused("no lock")
  }
  let mut p : Person? = None
  for e in entries {
    p = Some(person_step(p, e, sub, c))
  }
  p.unwrap()
}

///|
/// The person's log with one more entry (`was`: none before its genesis); raises why it does not follow.
fn person_step(was : Person?, e : Json, sub : String, c : &Crypto) -> Person raise LockError {
  let v = Some(e)
  guard safe_num(field(v, "v")) == Some(1.0) && text_of(field(v, "ws")) == Some(person_ws(sub)) else {
    raise Refused("an entry of another lock")
  }
  guard safe_int(field(v, "at")) is Some(_) else { raise Refused("at is unix seconds") }
  let follows = match (safe_int(field(v, "seq")), was) {
    (Some(seq), None) => seq.to_int64() == 0L
    (Some(seq), Some(w)) => @history.follows(false, w.seq.to_int64(), seq.to_int64())
    (None, _) => false
  }
  let kept_on = match was {
    None => field(v, "prev") is Some(Null)
    Some(w) => text_of(field(v, "prev")) == Some(w.head)
  }
  guard follows && kept_on else { raise Refused("the entry does not follow this lock's head") }
  let key = sig_key(e)
  let b = field(v, "body")
  let kind = text_of(field(v, "kind")).unwrap_or("")
  let hash = entry_hash(e, c)
  let devices : Map[String, PersonDevice] = match was {
    None => Map([])
    Some(w) => copy(w.devices)
  }
  let mut webs : Map[String, PersonWeb] = match was {
    None => Map([])
    Some(w) => w.webs
  }
  let mut removed_webs : Map[String, Unit] = match was {
    None => Map([])
    Some(w) => w.removed_webs
  }
  let mut recovery_pubs : Map[String, String] = match was {
    None => Map([])
    Some(w) => w.recovery_pubs
  }
  let mut recovery_succeeds : Map[String, Array[PersonSucceed]] = match was {
    None => Map([])
    Some(w) => w.recovery_succeeds
  }
  let at = safe_int(field(v, "at")).unwrap()
  match was {
    None => {
      guard kind == "genesis" && text_of(field(b, "sub")) == Some(sub) else { raise Refused("a lock starts with its genesis") }
      if field(b, "recovery_pub") is Some(_) || field(b, "recovery_succeeds") is Some(_) {
        raise Refused("recovery fields belong on a device entry after genesis")
      }
      let first = person_device(field(b, "device"), c)
      guard first.key == key else { raise Refused("the genesis is signed by the device it names") }
      devices[first.key] = first
    }
    Some(w) =>
      match kind {
        "device" => {
          guard @role.person_changes(devices.contains(key), false) else { raise Refused("not signed by a device on the lock") }
          let d = person_device(b, c)
          // (its key on the log already: that device said again, its signer the one said now, those said before kept)
          let had = match devices.get(d.key) {
            Some(was) if was.id == d.id => was.sign_keys
            _ => []
          }
          let sign_keys = match d.sign_key {
            Some(k) if !had.contains(k) => [..had, k]
            _ => had
          }
          devices[d.key] = { ..d, sign_keys }
          if field(b, "recovery_pub") is Some(rp_v) {
            let rp = Some(rp_v)
            guard obj_keys(rp) is Some(rks) && keys_exact(rks, ["t", "pub", "sig"]) && text_of(field(rp, "t")) is Some(t) && is_hex32(t) && text_of(field(rp, "pub")) is Some(rpub) else {
              raise Refused("recovery_pub is {t, pub, sig}")
            }
            guard rpub.has_prefix("ed25519:") && c.valid_key_id(rpub) else {
              raise Refused("recovery_pub.pub is an ed25519 key")
            }
            guard text_of(field(rp, "sig")) is Some(rsig) && is_hex_of(rsig, 128) else {
              raise Refused("recovery_pub.sig is a 64-byte hex signature")
            }
            if !c.tagged_sig_valid(rpub, rsig, person_recovery_pub_tag, recovery_pub_digest(sub, t, w.genesis, rpub, c)) {
              raise Refused("recovery_pub signature invalid")
            }
            match recovery_pubs.get(t) {
              Some(existing) => {
                if existing != rpub {
                  raise Refused("recovery_pub cannot be changed once set")
                }
              }
              None => {
                if recovery_pubs.length() >= max_recovery_tags {
                  raise Refused("too many recovery_pub entries")
                }
                recovery_pubs = copy(recovery_pubs)
                recovery_pubs[t] = rpub
              }
            }
          }
          if field(b, "recovery_succeeds") is Some(rs_v) {
            let rs = Some(rs_v)
            guard obj_keys(rs) is Some(sks) && keys_exact(sks, ["t", "roots"]) && text_of(field(rs, "t")) is Some(t) && is_hex32(t) else {
              raise Refused("recovery_succeeds is {t, roots}")
            }
            guard field(rs, "roots") is Some(Array(rxs)) && rxs.length() >= 1 && rxs.length() <= max_recovery_succeeds else {
              raise Refused("recovery_succeeds.roots is a non-empty list")
            }
            guard recovery_pubs.get(t) is Some(rpub) && rpub.has_prefix("ed25519:") else {
              raise Refused("recovery_succeeds requires an active recovery_pub")
            }
            if !recovery_succeeds.contains(t) && recovery_succeeds.length() >= max_recovery_tags {
              raise Refused("too many recovery_succeeds entries")
            }
            let next_list : Array[PersonSucceed] = match recovery_succeeds.get(t) {
              Some(existing) => existing.copy()
              None => []
            }
            let seen_in_entry : Array[String] = []
            for item in rxs {
              let iv = Some(item)
              guard obj_keys(iv) is Some(iks) && keys_exact(iks, ["root", "sig"]) else {
                raise Refused("recovery_succeeds item is {root, sig}")
              }
              guard text_of(field(iv, "root")) is Some(rroot) && is_hex32(rroot) && rroot != w.genesis else {
                raise Refused("recovery_succeeds root must be a prior 32-byte hex genesis")
              }
              guard !seen_in_entry.contains(rroot) else {
                raise Refused("recovery_succeeds roots must be distinct")
              }
              seen_in_entry.push(rroot)
              guard text_of(field(iv, "sig")) is Some(ssig) && is_hex_of(ssig, 128) else {
                raise Refused("recovery_succeeds sig is a 64-byte hex signature")
              }
              if !c.tagged_sig_valid(rpub, ssig, person_recovery_succeed_tag, recovery_succeed_digest(sub, t, rroot, w.genesis, c)) {
                raise Refused("recovery_succeeds signature invalid")
              }
              if !next_list.iter().any(fn(x) { x.root == rroot }) {
                if next_list.length() >= max_recovery_succeeds {
                  raise Refused("too many recovery_succeeds roots")
                }
                next_list.push({ root: rroot, at })
              }
            }
            recovery_succeeds = copy(recovery_succeeds)
            recovery_succeeds[t] = next_list
          }
        }
        "device.remove" => {
          guard text_of(field(b, "key")) is Some(gone) && devices.contains(gone) else { raise Refused("no such device") }
          guard @role.person_changes(devices.contains(key), devices.length() == 1) else {
            raise Refused("not signed by a device on the lock, or its last")
          }
          devices.remove(gone)
        }
        "ws" | "web" | "web.remove" => {
          guard devices.contains(key) else { raise Refused("not signed by a device on the lock") }
          let keys = match b {
            Some(Object(m)) => m.keys().collect()
            _ => []
          }
          let only = fn(want : Array[String]) { keys.length() == want.length() && want.iter().all(fn(k) { keys.contains(k) }) }
          if kind == "ws" {
            guard only(["t", "h"]) && is_id(field(b, "t")) && is_id(field(b, "h")) else { raise Refused("a statement is {t, h}") }
          } else if kind == "web" {
            guard only(["id", "label", "exp"]) && is_id(field(b, "id")) && text_of(field(b, "label")) is Some(label) && safe_int(field(b, "exp")) is Some(exp) else {
              raise Refused("a web device is {id, label, exp}")
            }
            // (the only bound is the entry's own `at`: what its signer says the time is)
            guard exp <= at + web_device_secs else { raise Refused("a web device lasts 31 days at most") }
            webs = copy(webs)
            let id = text_of(field(b, "id")).unwrap()
            webs[id] = { id, label, at, exp }
            if removed_webs.contains(id) {
              removed_webs = copy(removed_webs)
              removed_webs.remove(id)
            }
          } else {
            guard only(["id"]) && is_id(field(b, "id")) else { raise Refused("a web device is taken off by its id") }
            webs = copy(webs)
            webs.remove(text_of(field(b, "id")).unwrap())
            removed_webs = copy(removed_webs)
            removed_webs[text_of(field(b, "id")).unwrap()] = ()
          }
        }
        _ => raise Refused("unknown entry kind " + kind)
      }
  }
  if !c.sig_valid(sig_of(e), hash, [], "", false) {
    raise Refused("signature invalid")
  }
  match was {
    None => { sub, genesis: hash, head: hash, seq: 0.0, devices, webs, recovery_pubs, recovery_succeeds, removed_webs }
    Some(w) => { sub, genesis: w.genesis, head: hash, seq: w.seq + 1.0, devices, webs, recovery_pubs, recovery_succeeds, removed_webs }
  }
}

///|
/// A connection let in by a person's own lock (`entries`, the chain it brought): the lock is the one its member bound in
/// this workspace, and its device is on it. The member's role is the lock's. Raises a refusal why not.
pub fn admit_person(s : LockState, sub : String, endpoint : String, base : String?, proof : String?, entries : Array[Json], c : &Crypto) -> (PersonDevice, String, Person) raise LockError {
  guard s.members.get(sub) is Some(member) else { raise Refusal("not a member in the workspace's lock") }
  let person = fold_person(entries, sub, c) catch {
    Refused(why) | Refusal(why) => raise Refusal(why)
    e => raise e
  }
  let pinned = s.persons.get(sub) == Some(person.genesis)
  let base = base.unwrap_or("")
  let proved = base != "" && proof is Some(p) && p != "" && is_hex32(base) && c.endpoint_proof(s.ws, base, endpoint, p)
  let mut on : PersonDevice? = None
  for _, d in person.devices {
    if d.id == base {
      on = Some(d)
    }
  }
  if @role.person_admits(pinned, proved, on is Some(_)) {
    (on.unwrap(), member.role, person)
  } else {
    raise Refusal("this device is not on the lock its person bound in this workspace")
  }
}
