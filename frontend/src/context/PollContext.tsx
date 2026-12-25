import React, { createContext, useContext, useRef, useCallback, useEffect } from 'react';
import { api } from '../api/api';
import { useAppStore } from '../store/useAppStore';
import { useConfigStore } from '../store/useConfigStore';

interface PollContextType {
  startPoll: (id: string, opPath: string) => void;
  refresh: (silent?: boolean) => Promise<any[]>;
}

const PollContext = createContext<PollContextType | null>(null);

export const usePollContext = () => {
  const ctx = useContext(PollContext);
  if (!ctx) throw new Error('usePollContext must be used within PollProvider');
  return ctx;
};

interface PollTask {
  id: string;
  stage: 'operation' | 'moderation';
  resourceId: string;
  attempts: number;
  nextCheckAt: number;
  inFlight: boolean;
}

const MAX_CONCURRENT_CHECKS = 3;
const OPERATION_INTERVAL_MS = 15000;
const MODERATION_BACKOFF_MS = [30000, 60000, 120000, 300000];
const REFRESH_INTERVAL_MS = 60000;

export const PollProvider = ({ children }: { children: React.ReactNode }) => {
  const { setItems, setLoading, updateItemLocal, addLog } = useAppStore();
  const { restoreFromDB } = useConfigStore();
  const tasksRef = useRef<Map<string, PollTask>>(new Map());

  const refresh = useCallback(async (silent: boolean = false) => {
    if (!silent) setLoading(true);
    try {
      const data = await api.getQueue();
      setItems(data);
      return data;
    } catch (error: any) {
      addLog(`Failed to fetch queue: ${error.message}`, 'error');
      return [];
    } finally {
      if (!silent) setLoading(false);
    }
  }, [setItems, setLoading, addLog]);

  const cleanupLegacyFile = useCallback((id: string) => {
    api.removeLocalBlob(id);
    const currentItem = useAppStore.getState().items.find(i => i.id === id);
    if (currentItem?.file_path && currentItem.file_path !== 'local') {
      api.deleteFileOnly(id).catch(() => {});
    }
  }, []);

  const scheduleModeration = useCallback((id: string, assetId: string) => {
    tasksRef.current.set(id, {
      id,
      stage: 'moderation',
      resourceId: assetId,
      attempts: 0,
      nextCheckAt: Date.now() + MODERATION_BACKOFF_MS[0],
      inFlight: false,
    });
  }, []);

  const startPoll = useCallback((id: string, opPath: string) => {
    const resourceId = opPath.split('/').pop();
    if (!resourceId) return;
    tasksRef.current.set(id, {
      id,
      stage: 'operation',
      resourceId,
      attempts: 0,
      nextCheckAt: Date.now() + OPERATION_INTERVAL_MS,
      inFlight: false,
    });
    addLog(`[Item:${id}] Monitoring asset status...`, 'info');
  }, [addLog]);

  const runOperationCheck = useCallback(async (task: PollTask) => {
    try {
      const res = await api.checkOperation(task.resourceId);

      if (!res.success) {
        tasksRef.current.delete(task.id);
        addLog(`[Item:${task.id}] Polling stopped: ${res.error}`, 'error');
        await api.updateItem(task.id, { status: 'error', errorMessage: res.error || 'Invalid API Key or Operation Error' });
        updateItemLocal(task.id, { status: 'error', errorMessage: res.error || 'Invalid API Key or Operation Error' });
        return;
      }

      const op = res.operation;
      if (op.done) {
        if (op.response) {
          const assetId = op.response.assetId;
          addLog(`[Item:${task.id}] Roblox approved transfer. Asset ID: ${assetId}`, 'success');
          await api.updateItem(task.id, { status: 'reviewing', assetId });
          updateItemLocal(task.id, { status: 'reviewing', assetId });
          scheduleModeration(task.id, assetId);
        } else if (op.error) {
          tasksRef.current.delete(task.id);
          const msg = op.error.message || 'Roblox rejected the file';
          addLog(`[Item:${task.id}] Roblox Error: ${msg}`, 'error');
          await api.updateItem(task.id, { status: 'error', errorMessage: msg });
          updateItemLocal(task.id, { status: 'error', errorMessage: msg });
        }
        return;
      }

      task.attempts += 1;
      task.nextCheckAt = Date.now() + OPERATION_INTERVAL_MS;
    } catch {
      task.attempts += 1;
      task.nextCheckAt = Date.now() + OPERATION_INTERVAL_MS * 2;
      addLog(`[Item:${task.id}] Connection error during polling. Retrying...`, 'warning');
    } finally {
      task.inFlight = false;
    }
  }, [addLog, updateItemLocal, scheduleModeration]);

  const runModerationCheck = useCallback(async (task: PollTask) => {
    try {
      addLog(`[Item:${task.id}] Checking moderation status for asset: ${task.resourceId}`, 'info');
      const metaRes = await api.getAssetMeta(task.resourceId);

      if (metaRes && metaRes.success === false) {
        tasksRef.current.delete(task.id);
        addLog(`[Item:${task.id}] Asset metadata check failed: ${metaRes.error}`, 'error');
        await api.updateItem(task.id, { status: 'error', errorMessage: metaRes.error || 'Failed to check asset moderation' });
        updateItemLocal(task.id, { status: 'error', errorMessage: metaRes.error || 'Failed to check asset moderation' });
        return;
      }

      const robloxData = metaRes?.metadata || metaRes?.data || metaRes;
      const moderationResult = robloxData?.moderationResult || robloxData?.moderation_result;
      const moderationState = (moderationResult?.moderationState || moderationResult?.moderation_state || '').trim().toLowerCase();

      if (moderationState === 'approved' || moderationState === 'moderation_state_approved') {
        tasksRef.current.delete(task.id);
        addLog(`[Item:${task.id}] Moderation PASSED! Asset is live.`, 'success');
        await api.updateItem(task.id, { status: 'success' });
        updateItemLocal(task.id, { status: 'success' });
        cleanupLegacyFile(task.id);
        return;
      }

      if (moderationState === 'rejected' || moderationState === 'moderation_state_rejected') {
        tasksRef.current.delete(task.id);
        addLog(`[Item:${task.id}] Moderation REJECTED by Roblox.`, 'error');
        await api.updateItem(task.id, { status: 'rejected' });
        updateItemLocal(task.id, { status: 'rejected' });
        cleanupLegacyFile(task.id);
        return;
      }

      // Adaptive backoff for long moderation checks: 30s -> 60s -> 120s -> 300s
      task.attempts += 1;
      const delay = MODERATION_BACKOFF_MS[Math.min(task.attempts, MODERATION_BACKOFF_MS.length - 1)];
      task.nextCheckAt = Date.now() + delay;
    } catch {
      task.attempts += 1;
      const delay = MODERATION_BACKOFF_MS[Math.min(task.attempts, MODERATION_BACKOFF_MS.length - 1)];
      task.nextCheckAt = Date.now() + delay;
    } finally {
      task.inFlight = false;
    }
  }, [addLog, updateItemLocal, cleanupLegacyFile]);

  useEffect(() => {
    const init = async () => {
      const storedUser = localStorage.getItem('disperser_user');
      if (storedUser) {
        const { id } = JSON.parse(storedUser);
        await restoreFromDB(id);
      }

      const data = await refresh();
      if (Array.isArray(data)) {
        data.forEach((item: any) => {
          if (item.status === 'processing' && item.operationPath) {
            startPoll(item.id, item.operationPath);
          } else if (item.status === 'reviewing' && item.assetId) {
            scheduleModeration(item.id, item.assetId);
          }
        });
      }
    };
    init();

    // Single centralized scheduler loop (max 3 concurrent checks, pauses when tab hidden)
    const scheduler = setInterval(() => {
      if (document.hidden) return;
      const now = Date.now();
      const tasks = Array.from(tasksRef.current.values());
      const inFlightCount = tasks.filter(t => t.inFlight).length;
      const slots = Math.max(0, MAX_CONCURRENT_CHECKS - inFlightCount);
      if (slots === 0) return;

      const due = tasks
        .filter(t => !t.inFlight && t.nextCheckAt <= now)
        .sort((a, b) => a.nextCheckAt - b.nextCheckAt)
        .slice(0, slots);

      for (const task of due) {
        task.inFlight = true;
        if (task.stage === 'operation') void runOperationCheck(task);
        else void runModerationCheck(task);
      }
    }, 5000);

    // Background Supabase refresh only when tab is visible and items are active
    const refreshInterval = setInterval(() => {
      if (document.hidden) return;
      const hasActive = useAppStore.getState().items.some(
        i => i.status === 'uploading' || i.status === 'processing' || i.status === 'reviewing'
      );
      if (hasActive || tasksRef.current.size > 0) {
        void refresh(true);
      }
    }, REFRESH_INTERVAL_MS);

    return () => {
      clearInterval(scheduler);
      clearInterval(refreshInterval);
      tasksRef.current.clear();
    };
  }, [refresh, startPoll, scheduleModeration, restoreFromDB, runOperationCheck, runModerationCheck]);

  return (
    <PollContext.Provider value={{ startPoll, refresh }}>
      {children}
    </PollContext.Provider>
  );
};
