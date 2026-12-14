// Only creation can grant short retention. Removing the grant protects the chat even after
// the last mark is undone. A restore never imports grants. Recheck inside the deletion transaction.
import type { DatabaseSync } from "node:sqlite";

export const CMFT_RETENTION = `CREATE TABLE IF NOT EXISTS cmft_short_lived (
  session TEXT PRIMARY KEY, first_id TEXT NOT NULL, version INTEGER NOT NULL,
  days INTEGER NOT NULL, explicit INTEGER NOT NULL, due INTEGER
);
CREATE INDEX IF NOT EXISTS cmft_short_due ON cmft_short_lived(due,session) WHERE due IS NOT NULL;
CREATE TRIGGER IF NOT EXISTS cmft_short_clock AFTER UPDATE OF archived_at ON sessions
WHEN NEW.archived_at IS NOT NULL BEGIN
  UPDATE cmft_short_lived SET due=NEW.archived_at+days*86400000 WHERE session=NEW.key AND explicit=0;
END;
CREATE TRIGGER IF NOT EXISTS cmft_success AFTER UPDATE OF ended_at,outcome,declared ON turns
WHEN NEW.ended_at IS NOT NULL BEGIN
  DELETE FROM cmft_short_lived WHERE session=NEW.session_key AND
    (NEW.outcome IS NOT 'completed' OR COALESCE(NEW.declared,'') NOT IN ('final','all_done'));
  UPDATE cmft_short_lived SET due=NEW.ended_at+days*86400000 WHERE session=NEW.session_key AND explicit=1 AND due IS NULL;
END;
CREATE TRIGGER IF NOT EXISTS cmft_keep_member AFTER INSERT ON sessions WHEN NEW.conv IS NOT NULL AND NEW.conv<>NEW.key BEGIN
  DELETE FROM cmft_short_lived WHERE session=NEW.conv;
END;
CREATE TRIGGER IF NOT EXISTS cmft_keep_group AFTER UPDATE OF conv ON sessions WHEN NEW.conv IS NOT NULL AND NEW.conv<>NEW.key BEGIN
  DELETE FROM cmft_short_lived WHERE session IN (NEW.conv,NEW.key);
END;
CREATE TRIGGER IF NOT EXISTS cmft_keep_job AFTER INSERT ON jobs BEGIN
  DELETE FROM cmft_short_lived WHERE session=NEW.session_key;
END;
CREATE TRIGGER IF NOT EXISTS cmft_keep_delete AFTER DELETE ON sessions BEGIN
  DELETE FROM cmft_short_lived WHERE session=OLD.key;
END;
CREATE TRIGGER IF NOT EXISTS cmft_keep_unarchive AFTER UPDATE OF archived_at ON sessions WHEN OLD.archived_at IS NOT NULL AND NEW.archived_at IS NULL BEGIN
  DELETE FROM cmft_short_lived WHERE session=NEW.key;
END;
CREATE TRIGGER IF NOT EXISTS cmft_keep_inbound AFTER INSERT ON cloud_channel_inbound BEGIN
  DELETE FROM cmft_short_lived WHERE session=NEW.chat_key AND first_id<>NEW.id;
END;
CREATE TRIGGER IF NOT EXISTS cmft_keep_turn AFTER INSERT ON turns WHEN EXISTS(SELECT 1 FROM cmft_short_lived WHERE session=NEW.session_key) AND EXISTS(SELECT 1 FROM turns WHERE session_key=NEW.session_key LIMIT 1 OFFSET 1) BEGIN
  DELETE FROM cmft_short_lived WHERE session=NEW.session_key;
END;
CREATE TRIGGER IF NOT EXISTS cmft_keep_pin AFTER INSERT ON pins BEGIN
  DELETE FROM cmft_short_lived WHERE session=NEW.session;
END;
CREATE TRIGGER IF NOT EXISTS cmft_keep_kept_chats AFTER INSERT ON kept_chats BEGIN
  DELETE FROM cmft_short_lived WHERE session IN (SELECT session FROM thread_sessions WHERE thread=NEW.thread);
END;
CREATE TRIGGER IF NOT EXISTS cmft_keep_shown_chats AFTER INSERT ON shown_chats BEGIN
  DELETE FROM cmft_short_lived WHERE session IN (SELECT session FROM thread_sessions WHERE thread=NEW.thread);
END;
CREATE TRIGGER IF NOT EXISTS cmft_keep_reads AFTER INSERT ON reads BEGIN
  DELETE FROM cmft_short_lived WHERE session IN (SELECT session FROM thread_sessions WHERE thread=NEW.thread);
END;
CREATE TRIGGER IF NOT EXISTS cmft_keep_hidden_chats AFTER INSERT ON hidden_chats BEGIN
  DELETE FROM cmft_short_lived WHERE session IN (SELECT session FROM thread_sessions WHERE thread=NEW.thread);
END;
CREATE TRIGGER IF NOT EXISTS cmft_keep_thread AFTER UPDATE OF default_hidden,project,shown_at ON threads WHEN (OLD.default_hidden=1 AND NEW.default_hidden=0) OR NEW.project IS NOT NULL OR NEW.shown_at IS NOT NULL BEGIN
  DELETE FROM cmft_short_lived WHERE session IN (SELECT session FROM thread_sessions WHERE thread=NEW.id);
END;
CREATE TRIGGER IF NOT EXISTS cmft_keep_relation AFTER INSERT ON opened_chats BEGIN
  DELETE FROM cmft_short_lived WHERE session IN (NEW.parent,NEW.child);
END;
CREATE TRIGGER IF NOT EXISTS cmft_keep_joined AFTER INSERT ON thread_sessions WHEN EXISTS (SELECT 1 FROM thread_sessions WHERE thread=NEW.thread AND session<>NEW.session) OR EXISTS (SELECT 1 FROM thread_sessions WHERE session=NEW.session AND thread<>NEW.thread) BEGIN
  DELETE FROM cmft_short_lived WHERE session IN (SELECT session FROM thread_sessions WHERE thread=NEW.thread) OR session=NEW.session;
END;
CREATE TRIGGER IF NOT EXISTS cmft_keep_entry AFTER INSERT ON entries WHEN NEW.card IS NOT NULL OR NEW.options IS NOT NULL OR NEW.proposal IS NOT NULL OR NEW.declared='need_human' OR COALESCE(NEW.attachments,'[]')<>'[]' OR (NEW.author_kind='person' AND NOT EXISTS(SELECT 1 FROM cloud_channel_inbound WHERE id=NEW.ts)) BEGIN
  DELETE FROM cmft_short_lived WHERE session IN (SELECT session FROM thread_sessions WHERE thread=NEW.thread);
END;
CREATE TRIGGER IF NOT EXISTS cmft_keep_edited AFTER UPDATE OF attachments,card,options ON entries WHEN NEW.card IS NOT NULL OR NEW.options IS NOT NULL OR COALESCE(NEW.attachments,'[]')<>'[]' BEGIN
  DELETE FROM cmft_short_lived WHERE session IN (SELECT session FROM thread_sessions WHERE thread=NEW.thread);
END;
CREATE TRIGGER IF NOT EXISTS cmft_keep_letter AFTER INSERT ON letters BEGIN
  DELETE FROM cmft_short_lived WHERE session IN (SELECT session FROM thread_sessions WHERE thread=NEW.thread);
END;
`;

export const CMFT_REGISTER = `INSERT INTO cmft_short_lived(session,first_id,version,days,explicit)
SELECT ?1,?2,1,COALESCE(json_extract(?3,'$.retention_days'),7),
CASE WHEN json_type(?3,'$.ephemeral')='true' OR json_type(?3,'$.retention_days')='integer' THEN 1 ELSE 0 END
WHERE (json_type(?3,'$.ephemeral')='true' OR json_type(?3,'$.retention_days')='integer' OR substr(?4,1,12)='cmft:worker:')
AND (json_type(?3,'$.ephemeral') IS NULL OR json_type(?3,'$.ephemeral')='true')
AND (json_type(?3,'$.retention_days') IS NULL OR (json_type(?3,'$.retention_days')='integer' AND json_extract(?3,'$.retention_days') BETWEEN 1 AND 36500))
AND (json_type(?3,'$.trusted_attachment_refs') IS NULL OR (json_type(?3,'$.trusted_attachment_refs')='array' AND json_array_length(?3,'$.trusted_attachment_refs')=0)) AND NOT EXISTS(SELECT 1 FROM cloud_channel_sessions WHERE chat_key=?1)
AND NOT EXISTS(SELECT 1 FROM cloud_channel_inbound WHERE chat_key=?1)`;

export const CMFT_DUE = `SELECT session,due FROM cmft_short_lived WHERE due IS NOT NULL AND due<=?1 AND (due,session)>(?2,?3) ORDER BY due,session LIMIT 64`;

export const CMFT_READY = `SELECT r.session FROM cmft_short_lived r
JOIN sessions s ON s.key=r.session
JOIN cloud_channel_sessions c ON c.chat_key=s.key
JOIN cloud_channel_inbound i ON i.id=r.first_id AND i.chat_key=s.key
JOIN threads t ON t.home=s.key
JOIN thread_sessions ts ON ts.session=s.key AND ts.thread=t.id
WHERE r.session=?1 AND r.version=1 AND r.due<=?2 AND r.days>0
AND ((r.explicit=0 AND t.default_hidden=1 AND r.due=s.archived_at+r.days*86400000)
  OR (r.explicit=1 AND EXISTS (SELECT 1 FROM turns WHERE session_key=s.key AND outcome='completed'
    AND declared IN ('final','all_done') AND r.due=ended_at+r.days*86400000)))
AND NOT EXISTS(SELECT 1 FROM sessions WHERE conv=s.key AND key<>s.key)
AND NOT EXISTS(SELECT 1 FROM opened_chats WHERE (child_station='' AND child=s.key) OR (parent_station='' AND parent=s.key))
AND s.running=0 AND s.shown_at IS NULL AND s.cloud_evicted_at IS NULL
AND s.connect='channel' AND (s.conv IS NULL OR s.conv='' OR s.conv=s.key)
AND c.transport='connect' AND c.outbound_mode='mcp_only' AND json_valid(c.meta_json)
AND t.project IS NULL AND t.shown_at IS NULL AND t.cloud_evicted_at IS NULL
AND NOT EXISTS(SELECT 1 FROM thread_sessions WHERE thread=t.id AND session<>s.key)
AND NOT EXISTS(SELECT 1 FROM thread_sessions WHERE session=s.key AND thread<>t.id)
AND NOT EXISTS(SELECT 1 FROM deliveries WHERE session=s.key AND delivered_at IS NULL)
AND NOT EXISTS(SELECT 1 FROM jobs WHERE session_key=s.key)
AND EXISTS(SELECT 1 FROM turns WHERE session_key=s.key AND ended_at IS NOT NULL) AND NOT EXISTS(SELECT 1 FROM turns WHERE session_key=s.key LIMIT 1 OFFSET 1)
AND NOT EXISTS(SELECT 1 FROM turns WHERE session_key=s.key AND (ended_at IS NULL OR outcome IS NOT 'completed' OR COALESCE(declared,'') NOT IN ('final','all_done')))
AND NOT EXISTS(SELECT 1 FROM entries WHERE thread=t.id AND (card IS NOT NULL OR options IS NOT NULL OR proposal IS NOT NULL OR COALESCE(attachments,'[]')<>'[]'))
LIMIT 1`;

export function shortLivedChats(db: DatabaseSync, now: number, cursor = { due: 0, key: "" }): string[] {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cmft_short_lived'").get()) return [];
  const ready = db.prepare(CMFT_READY);
  const rows = db.prepare(CMFT_DUE).all(now, cursor.due, cursor.key);
  const last = rows.length === 64 ? rows.at(-1) : undefined;
  cursor.due = Number(last?.due ?? 0);
  cursor.key = String(last?.session ?? "");
  return rows.map((r) => String(r.session)).filter((key) => ready.get(key, now) !== undefined);
}
