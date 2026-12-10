// Live token meter for one `codex exec` run. `--json` only reports usage once, when the turn ends, so a
// limit based on it never fires while the run is burning tokens (2026-12-10: 68M in one run, cap 80M, and
// every run killed by the time limit was logged as 0). The session files carry a running total instead.
import { closeSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';

const day = ms => { const d = new Date(ms); return join(String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')); };

export function createRunMeter({ sessionsDir, startedAt }) {
  const files = new Map();
  let rootId;
  const scan = now => {
    for (const folder of new Set([day(startedAt), day(now)])) {
      let names; try { names = readdirSync(join(sessionsDir, folder)); } catch { continue; }
      for (const name of names) {
        const path = join(sessionsDir, folder, name);
        if (!name.endsWith('.jsonl') || files.has(path)) continue;
        try { if (statSync(path).mtimeMs < startedAt - 1000) continue; } catch { continue; }
        files.set(path, { offset: 0, rest: Buffer.alloc(0), id: undefined, parent: undefined, usage: undefined });
      }
    }
  };
  const readNew = (path, file) => {
    let fd; try { fd = openSync(path, 'r'); } catch { return; }
    try {
      const chunk = Buffer.alloc(1 << 20);
      for (let size; (size = readSync(fd, chunk, 0, chunk.length, file.offset)) > 0;) {
        file.offset += size;
        let data = Buffer.concat([file.rest, chunk.subarray(0, size)]);
        for (let end; (end = data.indexOf(10)) >= 0; data = data.subarray(end + 1)) {
          const line = data.subarray(0, end).toString('utf8');
          if (!file.id ? !line.includes('"session_meta"') : !line.includes('"token_count"')) continue;
          let event; try { event = JSON.parse(line); } catch { continue; }
          if (event.type === 'session_meta' && !file.id) {
            file.id = event.payload?.id;
            file.parent = event.payload?.source?.subagent?.thread_spawn?.parent_thread_id;
          } else if (event.payload?.type === 'token_count') file.usage = event.payload.info?.total_token_usage ?? file.usage;
        }
        file.rest = Buffer.from(data);
      }
    } finally { closeSync(fd); }
  };
  return {
    setRoot(id) { rootId = id; },
    /** Totals for the run and every sub-agent it started; undefined until the first usage record appears. */
    read(now = Date.now()) {
      if (!rootId) return undefined;
      scan(now);
      for (const [path, file] of files) readNew(path, file);
      const ids = new Set([rootId]);
      for (let size = 0; size !== ids.size;) { size = ids.size; for (const file of files.values()) if (file.parent && ids.has(file.parent)) ids.add(file.id); }
      const total = { tokens: 0, cached: 0, output: 0, sessions: 0 };
      for (const file of files.values()) {
        if (!ids.has(file.id) || !file.usage) continue;
        total.tokens += (file.usage.input_tokens ?? 0) + (file.usage.output_tokens ?? 0);
        total.cached += file.usage.cached_input_tokens ?? 0;
        total.output += file.usage.output_tokens ?? 0;
        total.sessions += 1;
      }
      return total.sessions ? total : undefined;
    },
  };
}
