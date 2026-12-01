/**
 * Loading and saving for an add-on screen (app/voice.tsx, app/spotify.tsx).
 *
 * - Loads on focus and, while `poll` is true and the screen is focused,
 *   re-reads every few seconds so the status line stays live. A refresh that
 *   arrives while a save is in flight is dropped so it can't undo the
 *   optimistic value.
 * - save() applies the change at once, sends it, then takes the mirror's
 *   answer; on failure it restores the previous state and shows a toast.
 *   Only one save runs at a time; screens disable their controls while
 *   `saving` is true.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useFocusEffect } from 'expo-router';
import * as Haptics from 'expo-haptics';
import type { ToastType } from '@/components';
import { addonErrorMessage, type AddonId } from '@/lib/addons';
import { logError } from '@/lib/errors';

const POLL_MS = 4000;

interface AddonResponse<S> {
  status: { installed: boolean; enabled: boolean };
  settings: S;
}

interface Options<S, R extends AddonResponse<S>> {
  addon: AddonId;
  load: () => Promise<R>;
  save: (changes: Partial<S>) => Promise<R>;
  /** Re-read while focused (e.g. only while installed and on). */
  poll?: (data: R) => boolean;
}

export function useAddonSettings<S extends object, R extends AddonResponse<S>>({
  addon,
  load,
  save,
  poll,
}: Options<S, R>) {
  const [data, setData] = useState<R | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [saving, setSaving] = useState(false);
  const [toast, setToast] = useState<{ message: string; type: ToastType } | null>(null);
  const [focused, setFocused] = useState(false);

  const dataRef = useRef<R | null>(null);
  const savingRef = useRef(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const apply = useCallback((next: R | null) => {
    dataRef.current = next;
    setData(next);
  }, []);

  /** quiet: a background poll; failures are ignored. */
  const fetchNow = useCallback(
    async (mode: 'load' | 'refresh' | 'quiet') => {
      try {
        const res = await load();
        if (!mounted.current || savingRef.current) return;
        apply(res);
        setLoadError(null);
      } catch (e) {
        if (!mounted.current) return;
        if (mode === 'quiet') return;
        if (!dataRef.current) {
          setLoadError(e);
        } else {
          setToast({
            message: addonErrorMessage(e, addon, 'Couldn’t refresh from the mirror.'),
            type: 'error',
          });
        }
      } finally {
        if (mounted.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [addon, apply, load]
  );

  useFocusEffect(
    useCallback(() => {
      setFocused(true);
      fetchNow('load');
      return () => setFocused(false);
    }, [fetchNow])
  );

  const shouldPoll = focused && data !== null && (poll ? poll(data) : false);
  useEffect(() => {
    if (!shouldPoll) return;
    const id = setInterval(() => fetchNow('quiet'), POLL_MS);
    return () => clearInterval(id);
  }, [shouldPoll, fetchNow]);

  const refresh = useCallback(() => {
    setRefreshing(true);
    fetchNow('refresh');
  }, [fetchNow]);

  const retry = useCallback(() => {
    setLoading(true);
    setLoadError(null);
    fetchNow('load');
  }, [fetchNow]);

  /**
   * Optimistic save. Resolves true when the mirror accepted the change.
   * `failMessage` is the toast for errors the contract doesn't name.
   */
  const update = useCallback(
    async (changes: Partial<S>, failMessage: string): Promise<boolean> => {
      const prev = dataRef.current;
      if (!prev || savingRef.current) return false;
      savingRef.current = true;
      setSaving(true);
      Haptics.selectionAsync();
      apply({
        ...prev,
        settings: { ...prev.settings, ...changes },
        status:
          'enabled' in changes && typeof changes.enabled === 'boolean'
            ? { ...prev.status, enabled: changes.enabled }
            : prev.status,
      });
      try {
        const res = await save(changes);
        if (mounted.current) apply(res);
        return true;
      } catch (e) {
        logError(`AddonSettings.${addon}.save`, e);
        if (mounted.current) {
          apply(prev);
          setToast({ message: addonErrorMessage(e, addon, failMessage), type: 'error' });
        }
        return false;
      } finally {
        savingRef.current = false;
        if (mounted.current) setSaving(false);
      }
    },
    [addon, apply, save]
  );

  /** True while a save is in flight (readable from timers, unlike `saving`). */
  const isBusy = useCallback(() => savingRef.current, []);

  return {
    data,
    isBusy,
    /** Replace the loaded state, e.g. after a request outside update(). */
    setData: apply,
    loading,
    refreshing,
    loadError,
    saving,
    toast,
    setToast,
    refresh,
    retry,
    update,
  };
}
