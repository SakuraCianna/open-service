import { useEffect, useRef, useState } from 'react';
import { apiMessage, msg, tr } from '../i18n';
import type { DownloadTask, DownloadTasksController } from '../types';

export const isDownloadActive = (task: DownloadTask) => ['queued', 'running', 'cancelling'].includes(task.status);

export function downloadStatusLabel(task: DownloadTask) {
  if (task.status === 'completed') return tr('downloader.text_f28461bb49');
  if (task.status === 'error') return tr('downloader.text_28384d7afd');
  if (task.status === 'cancelled') return tr('downloader.cancelled');
  if (task.status === 'cancelling') return tr('downloader.cancelling');
  if (task.status === 'queued') return tr('downloader.text_d6f766f2ad');
  switch (task.phase) {
    case 'resolving': return tr('downloader.resolving');
    case 'downloading': return tr('downloader.downloading');
    case 'processing': return tr('downloader.processing');
    case 'saving': return tr('downloader.saving');
    default: return tr('downloader.text_dc9591e56d');
  }
}

interface Options {
  accountKey: string | null;
  userEmail?: string;
  enabled?: boolean;
  notify: (type: 'ok' | 'err', text: string) => void;
}

export function useDownloadTasks({ accountKey, userEmail, enabled = true, notify }: Options): DownloadTasksController {
  const [tasks, setTasks] = useState<DownloadTask[]>([]);
  const [dataScope, setDataScope] = useState(accountKey);
  const [submitting, setSubmitting] = useState(false);
  const [pendingCancels, setPendingCancels] = useState(new Set<string>());
  const tasksRef = useRef<DownloadTask[]>([]);
  const scope = useRef(accountKey);
  scope.current = enabled ? accountKey : null;
  const notices = useRef(notify);
  notices.current = notify;
  const mounted = useRef(false);
  const requests = useRef(new Set<AbortController>());
  const listingRequest = useRef<AbortController | null>(null);
  const submitRequest = useRef<AbortController | null>(null);
  const cancelRequests = useRef(new Map<string, AbortController>());
  const listVersion = useRef(0);
  const pollTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const observed = useRef(new Set<string>());
  const announced = useRef(new Set<string>());
  const current = () => mounted.current && enabled && !!accountKey && scope.current === accountKey;

  const applyTasks = (next: DownloadTask[]) => {
    for (const task of next) {
      if (task.user_email !== userEmail) continue;
      if (isDownloadActive(task)) observed.current.add(task.id);
      else if (observed.current.has(task.id) && !announced.current.has(task.id)) {
        announced.current.add(task.id);
        if (task.status === 'completed') notices.current('ok', msg('taskDock.downloadCompleted', { name: task.output_file?.split('/').pop() || '' }));
        else if (task.status === 'error') notices.current('err', msg('taskDock.downloadFailed'));
      }
    }
    tasksRef.current = next;
    setTasks(next);
  };

  const schedulePoll = () => {
    if (pollTimer.current) clearTimeout(pollTimer.current);
    if (!current()) return;
    pollTimer.current = setTimeout(() => { void refresh(); }, tasksRef.current.some(isDownloadActive) ? 1000 : 3000);
  };

  const refresh = async (force = false) => {
    if (!current()) return;
    if (listingRequest.current && !listingRequest.current.signal.aborted) {
      if (!force) return;
      listingRequest.current.abort();
    }
    const controller = new AbortController();
    const version = listVersion.current;
    listingRequest.current = controller;
    requests.current.add(controller);
    try {
      const response = await fetch('/api/downloader/tasks', { signal: controller.signal });
      if (response.ok) {
        const data: DownloadTask[] = await response.json();
        if (current() && !controller.signal.aborted && version === listVersion.current) applyTasks(data);
      }
    } catch {} finally {
      requests.current.delete(controller);
      if (listingRequest.current === controller) {
        listingRequest.current = null;
        schedulePoll();
      }
    }
  };

  useEffect(() => {
    mounted.current = true;
    tasksRef.current = [];
    setTasks([]);
    setDataScope(accountKey);
    observed.current.clear(); announced.current.clear();
    listVersion.current += 1;
    setSubmitting(false); setPendingCancels(new Set());
    void refresh();
    return () => {
      mounted.current = false;
      if (pollTimer.current) clearTimeout(pollTimer.current);
      for (const controller of requests.current) controller.abort();
      requests.current.clear();
      listingRequest.current = null; submitRequest.current = null;
      cancelRequests.current.clear();
    };
  }, [accountKey, enabled]);

  const submit = async (input: { url: string; format_mode: string }) => {
    if (!current() || !input.url.trim() || submitRequest.current) return false;
    const controller = new AbortController();
    submitRequest.current = controller; requests.current.add(controller); setSubmitting(true);
    const valid = () => current() && !controller.signal.aborted;
    try {
      const response = await fetch('/api/downloader/tasks', { method: 'POST', signal: controller.signal,
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) });
      const data = await response.json();
      if (!valid()) return false;
      if (!response.ok) throw new Error(apiMessage(data) || msg('downloader.text_fc2c7ae8c4'));
      if (typeof data.id === 'string') observed.current.add(data.id);
      void refresh(true);
      notices.current('ok', msg('downloader.text_75563edb68'));
      return true;
    } catch (error: any) {
      if (valid()) notices.current('err', error.message);
      return false;
    } finally {
      requests.current.delete(controller);
      if (submitRequest.current === controller) {
        submitRequest.current = null;
        if (current()) setSubmitting(false);
      }
    }
  };

  const cancel = async (task: DownloadTask) => {
    if (!current() || !task.cancellable || !isDownloadActive(task) || cancelRequests.current.has(task.id)) return;
    const controller = new AbortController();
    cancelRequests.current.set(task.id, controller); requests.current.add(controller);
    listVersion.current += 1; listingRequest.current?.abort();
    setPendingCancels(old => new Set(old).add(task.id));
    const valid = () => current() && !controller.signal.aborted;
    try {
      const response = await fetch(`/api/downloader/tasks/${encodeURIComponent(task.id)}`, { method: 'DELETE', signal: controller.signal });
      const data = await response.json();
      if (!valid()) return;
      listVersion.current += 1; listingRequest.current?.abort();
      if (!response.ok) throw new Error(apiMessage(data) || msg('downloader.cancelFailed'));
      if (data.id === task.id) applyTasks(tasksRef.current.map(entry => entry.id === task.id && isDownloadActive(entry) ? data : entry));
    } catch (error: any) {
      if (valid()) notices.current('err', error.message || msg('downloader.cancelFailed'));
    } finally {
      requests.current.delete(controller);
      if (cancelRequests.current.get(task.id) === controller) {
        cancelRequests.current.delete(task.id);
        if (current()) {
          setPendingCancels(old => { const next = new Set(old); next.delete(task.id); return next; });
          void refresh(true);
        }
      }
    }
  };

  const visible = enabled && dataScope === accountKey;
  return { tasks: visible ? tasks : [], pendingCancels: visible ? pendingCancels : new Set(), submitting: visible && submitting, refresh, submit, cancel };
}
