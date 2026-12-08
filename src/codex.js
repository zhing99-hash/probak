export const CODEX_DIRECTORIES = new Set(['sessions', 'archived_sessions', 'attachments', 'skills']);
export const CODEX_FILES = new Set(['session_index.jsonl', 'history.jsonl', 'AGENTS.md']);
export const isCodexDatabase = (name) => /^(state|thread_history|memories)_\d+\.sqlite$/.test(name);

/** Report structure, never treat JSONL parsing as native session compatibility. */
export function summarizeCodex(snapshot) {
  const entries = snapshot.entries.filter((entry) => entry.dataset === 'codex' && entry.kind === 'file');
  const transcripts = entries.filter((entry) => /^(sessions|archived_sessions)\/.+\.jsonl$/i.test(entry.path));
  let readable = 0, malformed = 0, metadataRecords = 0, records = 0;
  for (const entry of transcripts) {
    let valid = true, lines = 0;
    for (const line of Buffer.from(entry.content, 'base64').toString('utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const event = JSON.parse(line);
        if (!event || typeof event !== 'object' || Array.isArray(event)) valid = false;
        else if (event.type === 'session_meta') metadataRecords++;
        lines++; records++;
      } catch { valid = false; }
    }
    if (valid && lines) readable++; else malformed++;
  }
  return {
    transcriptFiles: transcripts.length, readableJsonlFiles: readable, malformedOrEmptyFiles: malformed,
    records, metadataRecords,
    databaseSnapshots: entries.filter((entry) => entry.capture === 'sqlite-online-backup-v1').length,
    coverage: '仅归档白名单；未验证外部附件、云端数据或原生导入', nativeResume: '未验证'
  };
}

/** Bounded JSONL inspection; oversized lines are reported rather than accumulated. */
export async function summarizePreparedCodex(prepared) {
  if (!prepared.chunks) return summarizeCodex(prepared.snapshot);
  const files = prepared.snapshot.entries.filter((entry) => entry.dataset === 'codex' && entry.kind === 'file');
  const transcripts = files.filter((entry) => /^(sessions|archived_sessions)\/.+\.jsonl$/i.test(entry.path));
  const report = {
    transcriptFiles: transcripts.length, readableJsonlFiles: 0, malformedOrEmptyFiles: 0,
    oversizedLines: 0, records: 0, metadataRecords: 0,
    databaseSnapshots: files.filter((entry) => entry.capture === 'sqlite-online-backup-v1').length,
    coverage: '仅归档白名单；JSONL 单行检查上限 4 MiB；未验证外部附件、云端数据或原生导入', nativeResume: '未验证'
  };
  const MAX_LINE = 4 * 1024 * 1024;
  for (const entry of transcripts) {
    let parts = [], length = 0, oversized = false, valid = true, lines = 0;
    const line = () => {
      if (oversized) { report.oversizedLines++; valid = false; }
      else {
        const value = Buffer.concat(parts, length).toString('utf8');
        if (value.trim()) {
          try {
            const event = JSON.parse(value);
            if (!event || typeof event !== 'object' || Array.isArray(event)) valid = false;
            else if (event.type === 'session_meta') report.metadataRecords++;
            lines++; report.records++;
          } catch { valid = false; }
        }
      }
      parts = []; length = 0; oversized = false;
    };
    for await (const chunk of prepared.chunks(entry)) {
      let offset = 0;
      while (offset < chunk.length) {
        const end = chunk.indexOf(10, offset);
        const stop = end < 0 ? chunk.length : end;
        const slice = chunk.subarray(offset, stop);
        if (!oversized) {
          length += slice.length;
          if (length > MAX_LINE) { oversized = true; parts = []; }
          else parts.push(Buffer.from(slice)); // The input range reader reuses its buffer.
        }
        if (end >= 0) line();
        offset = end < 0 ? chunk.length : end + 1;
      }
    }
    if (length || oversized) line();
    if (valid && lines) report.readableJsonlFiles++; else report.malformedOrEmptyFiles++;
  }
  return report;
}
