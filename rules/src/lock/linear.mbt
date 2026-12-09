// A workspace chain that did not move, read with its members' own logs (`person` entries bind a member to one): each
// bound member's app devices are what their log says now, never what the chain keeps of them. So an app device the
// person took off their log, or a web page they took off there or that ran out, is out of every workspace that binds
// them at once, with nothing written on any workspace's chain; and a web page they put on their log counts in each of
// those workspaces as it does after a move (`state4.mbt`: its `at` no further ahead of the keeper's clock than
// `web_skew_secs`, not run out by it). A web page the chain itself names stays by its entry, as before (a device still
// approves one on the chain where it moved nowhere). A member bound to a log not given is let in by none of their app
// devices (fail closed, that member alone) and their log is named in `needs`, so the keeper asks for it. A member bound
// to none keeps what the chain says of them. Members, roles, passkeys, stations and settings stay the chain's.
//
// What this does not close: a bound owner's or admin's device taken off their own log still signs the chain's own
// changes (members, stations, settings, turning it off) until a `device.remove` of it lands on that chain, as the two
// logs keep no order between them; a device of theirs that reads their log writes it (client/core-ts `takeOffBound`,
// `keepToPerson`).

///|
pub(all) struct Linear {
  lock : LockState
  /// The genesis hashes of the logs a bound member is bound by that were not among those given (or did not fold).
  needs : Array[String]
  /// Since when and until when (unix seconds, `[from, until)`) this reading stands by the clock alone: the nearest web
  /// device's `at - web_skew_secs` or `exp` of a bound log passed, and the nearest to come (infinite where none).
  from : Double
  until : Double
}

///|
/// What the chain's own entries said of a web page of a member's (`device {kind: "web"}`, its genesis's too): whether
/// it was put on before the member was bound to a log of their own (`pre`), and by what (`key`, `passkey`).
priv struct ChainWeb {
  sub : String
  pre : Bool
  key : String
  passkey : Bool
}

///|
/// `s` (the chain `entries` folded, its own) with each bound member's devices as their log (`chains`, each log's active
/// chain) says at `now` (unix seconds, this keeper's clock). A chain turned off or moved, or one binding nobody, is `s`
/// itself. The maps it does not change are `s`'s own, as a state the rules make is read and never written on.
///
/// The chain is walked again for who signed each entry that took effect, so that a device the member's log no longer
/// has, which may still sign on a chain nobody took it off yet, changes nothing of theirs here:
/// - a member's first binding stands as it was signed; a later one (`person` to another log) stands only where an app
///   device on the log they were bound by signed it (never a passkey), or the new log succeeds that one by the 24-word
///   recovery key both pin under the workspace's tag (`succeeds`); else they stay bound to the log before (named in
///   `needs` where not given);
/// - a web page the chain put on for them after they were bound counts only where an app device on their log signed
///   it (never a passkey), one put on before stays by its entry, and none their log took off (`web.remove`) counts.
/// A chain that does not fold again so lets no bound member's device in, their logs all in `needs`.
pub fn resolve_linear_persons(
  s : LockState,
  entries : Array[Json],
  chains : Array[Array[Json]],
  now : Double,
  c : &Crypto,
) -> Linear {
  let inf = 1.0 / 0.0
  if s.disabled || s.moved is Some(_) || s.persons.length() == 0 {
    return { lock: s, needs: [], from: -inf, until: inf, }
  }
  // Index chains by their genesis `ws` once (O(K)) so per-member lookups never scan all K chains (O(N*K)),
  // preserving original order within each `ws` bucket.
  let by_ws : Map[String, Array[Array[Json]]] = Map([])
  for chain in chains {
    if chain.length() == 0 {
      continue
    }
    if text_of(field(Some(chain[0]), "ws")) is Some(ws) {
      match by_ws.get(ws) {
        Some(xs) => xs.push(chain)
        None => by_ws[ws] = [chain]
      }
    }
  }
  // (each member's log, folded once: `None` where not given)
  let logs : Map[String, Person?] = Map([])
  let log_of = fn(sub : String, root : String) -> Person? {
    let k = sub + "\u{0}" + root
    match logs.get(k) {
      Some(p) => p
      None => {
        let p = linear_log(by_ws, sub, root, c)
        logs[k] = p
        p
      }
    }
  }
  let bound : Map[String, String] = Map([])
  let webs : Map[String, ChainWeb] = Map([])
  let walked = entries.length() > 0 && walk(entries, c, log_of, bound, webs)
  // (a chain that does not fold again as it did: nobody bound is let in by any device of theirs)
  if !walked {
    bound.clear()
    for sub, root in s.persons {
      bound[sub] = root
    }
  }
  let is_bound = fn(sub : String) {
    bound.contains(sub) && s.members.contains(sub)
  }
  // (a device of the chain's that stays for a bound member: a web page put on before they were bound, or by an app
  // device on their log since, that their log did not take off)
  let keeps = fn(d : Device) -> Bool {
    if !is_bound(d.sub) {
      return true
    }
    guard walked &&
      d.kind == "web" &&
      webs.get(d.id) is Some(w) &&
      w.sub == d.sub else {
      return false
    }
    let p = log_of(d.sub, bound.get(d.sub).unwrap())
    if p is Some(p) && p.removed_webs.contains(d.id) {
      return false
    }
    w.pre || (p is Some(p) && !w.passkey && live_key(p, w.key))
  }
  let out : LockState = {
    ..s,
    devices: Map([]),
    sign_keys: Map([]),
    extra_devices: [],
    signed: Map([]),
    persons: Map([]),
  }
  for sub, root in bound {
    if s.members.contains(sub) {
      out.persons[sub] = root
    }
  }
  for id, d in s.devices {
    if keeps(d) {
      out.devices[id] = d
      if s.sign_keys.get(id) is Some(ks) {
        out.sign_keys[id] = ks
      }
    }
  }
  for entry in s.extra_devices {
    if keeps(entry.0) {
      out.extra_devices.push(entry)
    }
  }
  for sub, _ in s.signed {
    if !is_bound(sub) {
      out.signed[sub] = ()
    }
  }
  let needs : Array[String] = []
  let mut from = -inf
  let mut until = inf
  for sub, root in out.persons {
    // (a chain that does not fold again: every bound member waits on their log, none of their devices let in)
    guard walked && log_of(sub, root) is Some(p) else {
      if !needs.contains(root) {
        needs.push(root)
      }
      continue
    }
    for _, d in p.devices {
      put_member_device(
        out,
        {
          id: d.id,
          sub,
          kind: "app",
          label: d.label,
          sign_key: d.sign_key,
          endpoints: None,
          exp: None,
          by: None,
          own: true,
        },
        d.sign_keys,
      )
      if d.sign_key is Some(_) {
        out.signed[sub] = ()
      }
    }
    for _, w in p.webs {
      for x in [w.at - web_skew_secs, w.exp] {
        if x <= now {
          from = if x > from { x } else { from }
        } else {
          until = if x < until { x } else { until }
        }
      }
      if w.at <= now + web_skew_secs && now < w.exp {
        put_member_device(
          out,
          {
            id: w.id,
            sub,
            kind: "web",
            label: w.label,
            sign_key: None,
            endpoints: None,
            exp: Some(w.exp),
            by: None,
            own: true,
          },
          [],
        )
      }
    }
  }
  { lock: out, needs, from, until, }
}

///|
/// Whether log `p` succeeds log `was` (root `cur`) for `sub` in workspace `ws` by its 24-word recovery key: both pin
/// the same key under the workspace's tag (`recoveryWsTag`), and `p`'s `recovery_succeeds` there names `cur`, as the
/// station's succession graph counts an edge (`station/src/cloud/vault-lock.ts` `successionResult`). A key `p` pinned
/// for itself alone, one `was` never pinned, or one of another workspace's tag, never counts.
fn succeeds(
  was : Person,
  p : Person,
  sub : String,
  ws : String,
  cur : String,
  c : &Crypto,
) -> Bool {
  let t = c.sha256_hex("stillfail-person-recovery-ws/1:" + sub + ":" + ws)
  guard was.recovery_pubs.get(t) is Some(a) &&
    p.recovery_pubs.get(t) is Some(b) &&
    a == b &&
    a.has_prefix("ed25519:") &&
    p.recovery_succeeds.get(t) is Some(xs) else {
    return false
  }
  xs.iter().any(fn(x) { x.root == cur })
}

///|
/// `resolve_linear_persons`' walk of `entries` (none empty): each member's log they stand bound by (`bound`) and what
/// the chain said of each web page (`webs`), by who signed each entry that took effect. False where the chain does not
/// fold again as it did.
fn walk(
  entries : Array[Json],
  c : &Crypto,
  log_of : (String, String) -> Person?,
  bound : Map[String, String],
  webs : Map[String, ChainWeb],
) -> Bool {
  try {
    let mut st = genesis(entries[0], c)
    for _, d in st.devices {
      if d.kind == "web" {
        webs[d.id] = { sub: d.sub, pre: true, key: "", passkey: false, }
      }
    }
    for i in 1..<entries.length() {
      let e = entries[i]
      let key = sig_key(e)
      let by = signer(st, key, None)
      st = step(st, e, None, c, true)
      guard by is Some(by) && @role.takes_effect(by.own) else { continue }
      let b = match field(Some(e), "body") {
        None | Some(Null) => Some(Json::object(Map([])))
        x => x
      }
      match text_of(field(Some(e), "kind")) {
        Some("person") =>
          if text_of(field(b, "sub")) is Some(sub) &&
            text_of(field(b, "person")) is Some(root) {
            match bound.get(sub) {
              None => bound[sub] = root
              Some(cur) if cur != root => {
                let by_cur = match log_of(sub, cur) {
                  Some(p) => !by.passkey && live_key(p, key)
                  None => false
                }
                let succeeds = match (log_of(sub, cur), log_of(sub, root)) {
                  (Some(was), Some(p)) => succeeds(was, p, sub, st.ws, cur, c)
                  _ => false
                }
                if by_cur || succeeds {
                  bound[sub] = root
                }
              }
              _ => ()
            }
          }
        Some("member.remove") =>
          if text_of(field(b, "sub")) is Some(sub) {
            bound.remove(sub)
            for id in webs.keys().collect() {
              if webs.get(id).unwrap().sub == sub {
                webs.remove(id)
              }
            }
          }
        Some("device") =>
          if text_of(field(b, "id")) is Some(id) {
            if text_of(field(b, "kind")) == Some("web") &&
              text_of(field(b, "sub")) is Some(sub) {
              webs[id] = {
                sub,
                pre: !bound.contains(sub),
                key,
                passkey: by.passkey,
              }
            } else {
              webs.remove(id)
            }
          }
        Some("device.remove") =>
          if text_of(field(b, "id")) is Some(id) {
            webs.remove(id)
          }
        _ => ()
      }
    }
    true
  } catch {
    _ => false
  }
}

///|
/// Whether `key` is one an app device on log `p` signs with (now or before, while it is on it).
fn live_key(p : Person, key : String) -> Bool {
  key != "" &&
  p.devices
  .values()
  .any(fn(d) { d.sign_key == Some(key) || d.sign_keys.contains(key) })
}

///|
/// Member `sub`'s log of genesis hash `root` among `chains`, folded: the first given whose genesis is that and that
/// folds as `sub`'s; none where none does.
fn linear_log(
  by_ws : Map[String, Array[Array[Json]]],
  sub : String,
  root : String,
  c : &Crypto,
) -> Person? {
  guard by_ws.get(person_ws(sub)) is Some(candidates) else { return None }
  for chain in candidates {
    let genesis = entry_hash(chain[0], c) catch { _ => continue }
    if genesis != root {
      continue
    }
    if (Ok(fold_person(chain, sub, c)) catch { e => Err(e) }) is Ok(p) {
      return Some(p)
    }
  }
  None
}
