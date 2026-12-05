"""Run the host Vault contract with the Pion toolchain on PATH (Linux)."""

import json
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import sys
sys.dont_write_bytecode = True
from sockets import host, https, tunnels, ssh, rsa_agent, read_all, read_head

HERE = Path(__file__).resolve().parent


def seed(path, key, rsa):
    with sqlite3.connect(path) as db:
        db.executescript("""
            PRAGMA journal_mode=WAL;
            CREATE TABLE sessions(key TEXT PRIMARY KEY, ws TEXT, token TEXT UNIQUE, archived_at INTEGER);
            INSERT INTO sessions VALUES('s',NULL,'active',NULL),('b','team','other',NULL),('c','team','archived',1);
            CREATE TABLE vault_requests(ws TEXT,id TEXT,session TEXT,status TEXT,body TEXT,thread INTEGER,card_ts TEXT,PRIMARY KEY(ws,id));
            CREATE TABLE vault_plain(ws TEXT,id TEXT,owner TEXT,version INTEGER,body TEXT,PRIMARY KEY(ws,id));
            CREATE TABLE vault_plain_lasts(ws TEXT,owner TEXT,lasts TEXT,at INTEGER,PRIMARY KEY(ws,owner));
        """)
        for i in range(75):
            record = dict(vault="plain", owner="alice@example.com", session="s",
                          item="old-use", mode="proxy", at=i)
            if i == 1:
                record.update(owner="bob@example.com", item="other-owner")
            if i == 2:
                record.update(vault="shared", item="other-vault")
            if i == 3:
                record.update(item="duplicate-key")
            body = json.dumps(record)
            if i == 3:
                body = '{"vault":"wrong",' + body[1:]
            db.execute("INSERT INTO vault_requests VALUES('team',?,'s','granted',?,NULL,NULL)", (str(i), body))
        for item, kind, fields, modes in [
            ("api", "token", {"value": "synthetic-fixture-value"}, ["proxy"]),
            ("rsa-key", "ssh_key", {"private_key": rsa}, ["ssh"]),
            ("key", "ssh_key", {"private_key": key}, ["ssh"]),
        ]:
            body = dict(id=item, name=item, kind=kind, fields=fields, owner="alice@example.com",
                        listing=dict(modes=modes, hosts=["127.0.0.1"]))
            db.execute("INSERT INTO vault_plain VALUES('team',?,?,1,?)", (item, body["owner"], json.dumps(body)))


def install_node_lookup_triggers(db):
    # Keep the Node handover fixture even after Node itself upgrades the triggers.
    for name, event, previous in (("add", "INSERT", "NEW"), ("change", "UPDATE", "OLD")):
        db.execute(f"DROP TRIGGER vault_use_lookup_{name}")
        db.execute(f"""CREATE TRIGGER vault_use_lookup_{name} AFTER {event} ON vault_requests BEGIN
            DELETE FROM vault_use_lookup WHERE ws = {previous}.ws AND id = {previous}.id;
            INSERT OR REPLACE INTO vault_use_lookup
              SELECT NEW.ws, NEW.id, json_extract(NEW.body, '$.vault'), json_extract(NEW.body, '$.owner'), json_extract(NEW.body, '$.at')
              WHERE NEW.status IN ('granted', 'denied') AND json_extract(NEW.body, '$.save') IS NULL;
            END;""")


def guarded_lookups(db):
    return db.execute("""SELECT count(*) FROM sqlite_schema WHERE type='trigger'
                         AND name IN ('vault_use_lookup_add','vault_use_lookup_change')
                         AND instr(sql,'json_valid') > 0""").fetchone()[0]


def main():
    with tempfile.TemporaryDirectory(prefix="vault-host-") as tmp:
        root = Path(tmp)
        binary = root / "contract"
        subprocess.run(["pionc", "build", str(HERE), "-o", str(binary)], check=True)
        key = root / "test-key"
        subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(key)], check=True)
        db = root / "station.db"
        rsa = root / "rsa.pem"
        subprocess.run(["openssl", "genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:2048", "-out", rsa],
                       stderr=subprocess.PIPE, check=True)
        seed(db, key.read_text(), rsa.read_text())
        with host(binary, db, root, "history", "read") as (client, _, _):
            client.sendall(b"GET /vault/uses HTTP/1.1\r\nHost: localhost\r\n\r\n")
            assert read_head(client).startswith(b"HTTP/1.1 200 ")
            items = [r["item"] for r in json.loads(read_all(client))["uses"]]
            assert len(items) == 73 and items.count("duplicate-key") == 1 and items.count("old-use") == 72
        with sqlite3.connect(db) as writer:
            with writer:
                install_node_lookup_triggers(writer)
            assert guarded_lookups(writer) == 0
            writer.execute("BEGIN IMMEDIATE")
            with host(binary, db, root, "history", "hot") as (client, _, _):
                client.sendall(b"GET /vault/uses HTTP/1.1\r\nHost: localhost\r\n\r\n")
                assert read_head(client).startswith(b"HTTP/1.1 200 ")
                assert len(json.loads(read_all(client))["uses"]) == 73
            assert guarded_lookups(writer) == 0
            writer.rollback()
        subprocess.run([binary, db], cwd=root, check=True, timeout=30)
        print("SQLite history, archived tokens and concurrent grant lifecycle passed")
        with sqlite3.connect(db) as sql:
            assert guarded_lookups(sql) == 2
            sql.execute("INSERT INTO vaults VALUES('team','shared',0,?)", (json.dumps({"members": ["alice"]}),))
            sql.execute("INSERT INTO vault_items VALUES('team','shared','api',0,?)",
                        (json.dumps({"listing": {"kind": "token", "modes": ["env"], "hosts": []}}),))
        subprocess.run(["node", HERE / "locked.mjs", binary, db], check=True, timeout=30)
        https(binary, db, root)
        tunnels(binary, db, root)
        ssh(binary, db, root)
        rsa_agent(binary, db, root)
        print("HTTPS Bearer and Basic, HTTP refusal, slow duplex, cancellation and SSH signing passed")


if __name__ == "__main__":
    main()
