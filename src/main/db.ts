// Durable-database maintenance that pi-durable does not expose: removing a
// conversation and everything it owns. Runs on a second WAL connection, in a
// single transaction; callers must close the session's watch and abort any
// running turn first.
import { DatabaseSync } from "node:sqlite";

/**
 * Delete one conversation row plus its entries, tasks, submissions, and
 * documents (conversation-scoped and task-scoped), and the record_ids of
 * every removed row.
 */
export function deleteConversationRows(dbPath: string, conversationId: number): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 10000");
    db.exec("BEGIN");
    // record_ids first, while the owned rows still exist to enumerate.
    db.prepare(
      `DELETE FROM record_ids
       WHERE (record_type = 'entry' AND id IN (SELECT id FROM entries WHERE conversation_id = ?))
          OR (record_type = 'task' AND id IN (SELECT id FROM tasks WHERE conversation_id = ?))
          OR (record_type = 'submission' AND id IN (SELECT id FROM submissions WHERE conversation_id = ?))
          OR (record_type = 'document' AND id IN (
               SELECT id FROM documents
               WHERE (scope_kind = 'conversation' AND owner_id = ?)
                  OR (scope_kind = 'task' AND owner_id IN (SELECT id FROM tasks WHERE conversation_id = ?))))
          OR (record_type = 'conversation' AND id = ?)`
    ).run(conversationId, conversationId, conversationId, conversationId, conversationId, conversationId);
    db.prepare(
      `DELETE FROM document_revisions WHERE document_id IN (
         SELECT id FROM documents
         WHERE (scope_kind = 'conversation' AND owner_id = ?)
            OR (scope_kind = 'task' AND owner_id IN (SELECT id FROM tasks WHERE conversation_id = ?)))`
    ).run(conversationId, conversationId);
    db.prepare(
      `DELETE FROM documents
       WHERE (scope_kind = 'conversation' AND owner_id = ?)
          OR (scope_kind = 'task' AND owner_id IN (SELECT id FROM tasks WHERE conversation_id = ?))`
    ).run(conversationId, conversationId);
    db.prepare("DELETE FROM entries WHERE conversation_id = ?").run(conversationId);
    db.prepare("DELETE FROM tasks WHERE conversation_id = ?").run(conversationId);
    db.prepare("DELETE FROM submissions WHERE conversation_id = ?").run(conversationId);
    db.prepare("DELETE FROM conversations WHERE id = ?").run(conversationId);
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* transaction not open */
    }
    throw error;
  } finally {
    db.close();
  }
}
