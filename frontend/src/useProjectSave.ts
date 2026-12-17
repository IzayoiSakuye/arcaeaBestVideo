import { useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { CreateProjectSave, EnableProjectCloseGuard, OpenProjectSave, ResolveProjectClose, UpdateProjectSave } from '../wailsjs/go/app/App';
import type { app, score, store } from '../wailsjs/go/models';
import { EventsOn } from '../wailsjs/runtime';

type Draft = { project: score.Project; notes: string[]; acknowledged_notes: number[] };
type Target = { id: string } | { create: () => Promise<Draft> } | { copy: true };
type Options = {
  draft: Draft | null;
  busy: boolean;
  confirmLeave: () => boolean;
  restore: (draft: Draft) => void;
};

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export function useProjectSave({ draft, busy, confirmLeave, restore }: Options) {
  const [summary, setSummary] = useState<store.Summary>();
  const [status, setStatus] = useState('已保存');
  const [failure, setFailure] = useState('');
  const [message, setMessage] = useState('');
  const [locked, setLocked] = useState(false);
  const [guardError, setGuardError] = useState('');
  const [unresolved, setUnresolved] = useState('');
  const [attempt, setAttempt] = useState(0);
  const session = useRef({
    cursor: { id: '', session: '', revision: '' } as app.ProjectCursor,
    latest: null as Draft | null, saved: null as Draft | null,
    writing: null as Promise<boolean> | null, timer: 0, locked: false, closing: '',
  }).current;

  // 只用写入时捕获的快照推进进度。写入期间产生的编辑继续用新版本提交。
  async function drain() {
    try {
      while (session.latest && session.latest !== session.saved) {
        const snapshot = session.latest;
        setStatus('保存中…');
        session.cursor = await UpdateProjectSave(session.cursor, snapshot as store.State);
        session.saved = snapshot;
        window.clearTimeout(session.timer);
      }
      setFailure('');
      setStatus('已保存');
      return true;
    } catch (error) {
      setFailure(errorText(error));
      setStatus('保存失败');
      return false;
    }
  }

  function flush() {
    window.clearTimeout(session.timer);
    session.writing ??= drain().finally(() => { session.writing = null; });
    return session.writing;
  }

  useLayoutEffect(() => {
    if (!draft) return;
    const last = session.latest;
    if (last?.project === draft.project && last.notes === draft.notes && last.acknowledged_notes === draft.acknowledged_notes) return;
    session.latest = draft;
    setStatus('待保存');
    window.clearTimeout(session.timer);
    if (!session.writing) session.timer = window.setTimeout(flush, 400);
    return () => window.clearTimeout(session.timer);
  }, [draft?.project, draft?.notes, draft?.acknowledged_notes]);

  const confirm = useRef(confirmLeave);
  useLayoutEffect(() => { confirm.current = confirmLeave; });

  function lock() {
    if (session.locked || busy) return false;
    session.locked = true;
    // 编排序号和感想音频区间在失焦时提交，确认前先让 React 收齐这批编辑。
    flushSync(() => {
      if (document.activeElement instanceof HTMLInputElement) document.activeElement.blur();
      setLocked(true);
      setMessage('');
    });
    return true;
  }
  function unlock() {
    session.locked = false;
    setLocked(false);
  }

  async function change(target: Target) {
    if (!lock()) return;
    try {
      if (!confirm.current()) return;
      let result: app.ProjectSave;
      if ('copy' in target) {
        window.clearTimeout(session.timer);
        await session.writing;
        const current = session.latest;
        if (!current) return;
        // 新建接口会为缺少来源的歌曲填入全局设置。副本须保留原档的曲库默认来源。
        const songs = current.project.songs.map(song => song.video ? song : { ...song, video: {} });
        result = await CreateProjectSave(session.cursor, {
          ...current, project: { ...current.project, songs } as score.Project,
        } as store.State);
      } else {
        if (!await flush()) return;
        result = 'id' in target ? await OpenProjectSave(session.cursor, target.id)
          : await CreateProjectSave(session.cursor, await target.create() as store.State);
      }
      const next = { project: result.state.project!, notes: result.state.notes || [],
        acknowledged_notes: result.state.acknowledged_notes || [] } as Draft;
      session.cursor = result.cursor;
      session.latest = session.saved = next;
      flushSync(() => {
        setSummary(result.summary);
        setFailure('');
        setStatus('已保存');
        restore(next);
      });
    } catch (error) {
      setMessage(errorText(error));
    } finally {
      unlock();
    }
  }

  // 桥接异常时可重新解除拦截，不能重发可能已经过期的退出许可。
  async function cancelClose(request: string) {
    try {
      await ResolveProjectClose(request, session.cursor, false);
      setUnresolved('');
    } catch (error) {
      setMessage(errorText(error));
      setUnresolved(String(error).includes('关窗请求已失效') ? '' : request);
    }
  }

  const close = useRef<(request: string) => Promise<void>>(null);
  useLayoutEffect(() => {
    close.current = async (request) => {
      if (session.closing === request) return;
      session.closing = request;
      setUnresolved('');
      const acquired = lock();
      let allow = false;
      try {
        if (acquired) allow = confirm.current() && await flush();
        else setMessage('操作进行中，请稍后重新关闭窗口。');
      } finally {
        try {
          if (allow) await ResolveProjectClose(request, session.cursor, true);
          else await cancelClose(request);
        } catch (error) {
          allow = false;
          setMessage(errorText(error));
          if (!String(error).includes('存档已改变') && !String(error).includes('关窗请求已失效')) await cancelClose(request);
        } finally {
          session.closing = '';
          if (acquired && !allow) unlock();
        }
      }
    };
  });

  useLayoutEffect(() => {
    let live = true;
    const off = EventsOn('project:before-close', (request: string) => { void close.current?.(request); });
    // StrictMode 首次挂载会立即清理监听，等订阅稳定后再启用拦截。
    queueMicrotask(() => {
      if (live) void EnableProjectCloseGuard().then(() => {
        if (live) setGuardError('');
      }).catch(error => { if (live) setGuardError(errorText(error)); });
    });
    return () => { live = false; off(); };
  }, [attempt]);

  return { summary, revision: session.cursor.revision, status, failure, message, locked, change, flush, guardError,
    retryCancel: unresolved ? () => cancelClose(unresolved) : undefined,
    retryGuard: () => setAttempt(value => value + 1), dismiss: () => setMessage('') };
}
