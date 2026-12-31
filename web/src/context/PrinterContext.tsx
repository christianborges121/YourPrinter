import React, { createContext, useContext, useEffect, useState, useCallback, useRef } from 'react';
import type {
  ActiveSpoolData,
  FleetOverviewPrinter,
  MaterialStationStatus,
  PrinterContext,
  PrinterFeatures,
  PrinterNetworkCapabilities,
  PrinterStatusData,
} from '../types';
import { api } from '../services/api';
import { wsClient } from '../services/websocket';
import { getSavedContextId, setSavedContextId, getDisabledPrinterIds, setDisabledPrinterIds } from '../services/config';
import { addPrintHistoryItem } from '../services/printHistory';
import { normalizeProgressPercent } from '../utils/progress';

interface PrinterContextType {
  contexts: PrinterContext[];
  visibleContexts: PrinterContext[];
  activeContextId: string | null;
  activeContext: PrinterContext | null;
  status: PrinterStatusData | null;
  features: PrinterFeatures | null;
  capabilities: PrinterNetworkCapabilities | undefined;
  materialStation: MaterialStationStatus | null;
  activeSpool: ActiveSpoolData | null;
  fleetPrinters: FleetOverviewPrinter[];
  visibleFleetPrinters: FleetOverviewPrinter[];
  disabledPrinterIds: string[];
  serverConnected: boolean;
  isLoading: boolean;

  togglePrinterDisabled: (identifierOrPrinter: { contextId?: string | null; id?: string | null; name?: string } | string) => void;
  isPrinterDisabled: (identifierOrPrinter?: { contextId?: string | null; id?: string | null; name?: string } | string | null) => boolean;
  switchContext: (contextId: string) => Promise<boolean>;
  selectPrinterByIndex: (index: number) => Promise<boolean>;
  refreshStatus: () => Promise<void>;
  refreshFleet: () => Promise<void>;
  refreshAll: () => Promise<void>;

  pausePrint: () => Promise<boolean>;
  resumePrint: () => Promise<boolean>;
  cancelPrint: () => Promise<boolean>;
  clearStatus: () => Promise<boolean>;
  homeAxes: () => Promise<boolean>;
  setLed: (on: boolean) => Promise<boolean>;
  setBedTemp: (temp: number) => Promise<boolean>;
  setExtruderTemp: (temp: number, toolIndex?: number) => Promise<boolean>;
  setChamberTemp: (temp: number) => Promise<boolean>;
  setFiltration: (mode: 'off' | 'internal' | 'external') => Promise<boolean>;
  setCoolingFanSpeed: (percent: number) => boolean | Promise<boolean>;
  setPrintSpeed: (speedPercent: number) => Promise<boolean>;
  loadSlot: (slotId: number) => Promise<boolean>;
  unloadMaterial: () => Promise<boolean>;
  updateWatchdog: (config: {
    threshold?: number;
    auto_pause_enabled?: boolean;
    check_interval_sec?: number;
    consecutive_required?: number;
    alert_cooldown_sec?: number;
    watch_only_while_printing?: boolean;
  }) => Promise<boolean>;
  dismissWatchdogAlert: () => Promise<boolean>;
  jogAxis: (axis: string, distance: number) => boolean;
  extrudeFilament: (amountMm: number) => boolean;
  retractFilament: (amountMm: number) => boolean;
  homeSpecific: (axis: 'all' | 'xy' | 'z') => boolean;
  addPrinter: (details: {
    name: string;
    ipAddress: string;
    serialNumber?: string;
    checkCode?: string;
    printerModel?: string;
    connectNow?: boolean;
  }) => Promise<{ success: boolean; message?: string; error?: string; connectionError?: string }>;
  deletePrinter: (identifier: string) => Promise<{ success: boolean; message?: string; error?: string }>;
}

const PrinterStateContext = createContext<PrinterContextType | null>(null);

export const PrinterProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [contexts, setContexts] = useState<PrinterContext[]>([]);
  const [activeContextId, setActiveContextId] = useState<string | null>(getSavedContextId());
  const [status, setStatus] = useState<PrinterStatusData | null>(null);
  const [features, setFeatures] = useState<PrinterFeatures | null>(null);
  const [materialStation, setMaterialStation] = useState<MaterialStationStatus | null>(null);
  const [activeSpool, setActiveSpool] = useState<ActiveSpoolData | null>(null);
  const [fleetPrinters, setFleetPrinters] = useState<FleetOverviewPrinter[]>([]);
  const [disabledPrinterIds, setDisabledPrinterIdsState] = useState<string[]>(() => getDisabledPrinterIds());
  const [serverConnected, setServerConnected] = useState<boolean>(false);
  const [isLoading, setIsLoading] = useState<boolean>(true);

  const activeContextIdRef = useRef(activeContextId);
  activeContextIdRef.current = activeContextId;

  const isPrinterDisabled = useCallback(
    (identifierOrPrinter?: { contextId?: string | null; id?: string | null; name?: string } | string | null): boolean => {
      if (!identifierOrPrinter) return false;
      if (typeof identifierOrPrinter === 'string') {
        const clean = identifierOrPrinter.trim();
        if (!clean) return false;
        return disabledPrinterIds.includes(clean);
      }
      const name = identifierOrPrinter.name?.trim();
      const id = identifierOrPrinter.contextId?.trim() || (identifierOrPrinter as any).id?.trim();
      return Boolean(
        (name && disabledPrinterIds.includes(name)) ||
        (id && disabledPrinterIds.includes(id))
      );
    },
    [disabledPrinterIds]
  );

  const togglePrinterDisabled = useCallback(
    (identifierOrPrinter: { contextId?: string | null; id?: string | null; name?: string } | string) => {
      const key =
        typeof identifierOrPrinter === 'string'
          ? identifierOrPrinter.trim()
          : (identifierOrPrinter.name?.trim() || identifierOrPrinter.contextId?.trim() || (identifierOrPrinter as any).id?.trim() || '');

      if (!key) return;

      setDisabledPrinterIdsState((prev) => {
        const cleanPrev = prev.filter(
          (id) => typeof id === 'string' && id.trim().length > 0 && id !== 'undefined' && id !== 'null'
        );
        const isCurrentlyDisabled = cleanPrev.includes(key);
        const next = isCurrentlyDisabled
          ? cleanPrev.filter((id) => id !== key)
          : [...cleanPrev, key];
        setDisabledPrinterIds(next);
        return next;
      });
    },
    []
  );

  const visibleContexts = contexts.filter((c) => !isPrinterDisabled(c));

  const visibleFleetPrinters = fleetPrinters.filter((p) => !isPrinterDisabled(p));

  const activeContext =
    visibleContexts.find((c) => c.contextId === activeContextId) ||
    visibleContexts[0] ||
    contexts.find((c) => c.contextId === activeContextId) ||
    contexts[0] ||
    null;

  // Auto-switch away from disabled context if active
  useEffect(() => {
    if (visibleContexts.length > 0 && activeContextId) {
      const isCurrentDisabled =
        disabledPrinterIds.includes(activeContextId) ||
        !visibleContexts.some((c) => c.contextId === activeContextId);
      if (isCurrentDisabled && visibleContexts[0]) {
        setActiveContextId(visibleContexts[0].contextId);
        setSavedContextId(visibleContexts[0].contextId);
      }
    }
  }, [disabledPrinterIds, visibleContexts, activeContextId]);

  // Active print job state stabilizer: guards against transient null jobName or 0 progress
  const activeJobCacheRef = useRef<{
    jobName: string;
    progress: number;
    currentLayer?: number;
    totalLayers?: number;
    timeRemaining?: number;
    timeElapsed?: number;
    formattedEta?: string;
    elapsedTimeSeconds?: number;
    estimatedLength?: number;
    estimatedWeight?: number;
    lastSeen: number;
    transientGraceCount: number;
  } | null>(null);

  // Brief optimistic guard so in-flight polls cannot snap ledState back immediately after toggling
  const ledOverrideRef = useRef<{ value: boolean; expiresAt: number } | null>(null);

  const applyStatusWithStabilization = useCallback((rawIncoming: PrinterStatusData) => {
    const stateStr = (rawIncoming.printerState || '').toLowerCase();
    const isPrintingOrPaused = /print|pause|busy|running/i.test(stateStr);
    const isCompleted = /complet|finish|done/i.test(stateStr);
    const normProg = normalizeProgressPercent(rawIncoming.progress, isCompleted);

    let stabilized: PrinterStatusData = { ...rawIncoming, progress: normProg };

    if (isPrintingOrPaused && stabilized.jobName) {
      activeJobCacheRef.current = {
        jobName: stabilized.jobName,
        progress: stabilized.progress,
        currentLayer: stabilized.currentLayer,
        totalLayers: stabilized.totalLayers,
        timeRemaining: stabilized.timeRemaining,
        timeElapsed: stabilized.timeElapsed,
        formattedEta: stabilized.formattedEta,
        elapsedTimeSeconds: stabilized.elapsedTimeSeconds,
        estimatedLength: stabilized.estimatedLength,
        estimatedWeight: stabilized.estimatedWeight,
        lastSeen: Date.now(),
        transientGraceCount: 0,
      };
    } else if (
      isPrintingOrPaused &&
      !stabilized.jobName &&
      activeJobCacheRef.current &&
      Date.now() - activeJobCacheRef.current.lastSeen < 60_000
    ) {
      // Retain active job telemetry during transient null dropout
      stabilized = {
        ...stabilized,
        jobName: activeJobCacheRef.current.jobName,
        progress: stabilized.progress > 0 ? stabilized.progress : activeJobCacheRef.current.progress,
        currentLayer: stabilized.currentLayer ?? activeJobCacheRef.current.currentLayer,
        totalLayers: stabilized.totalLayers ?? activeJobCacheRef.current.totalLayers,
        timeRemaining: stabilized.timeRemaining ?? activeJobCacheRef.current.timeRemaining,
        timeElapsed: stabilized.timeElapsed ?? activeJobCacheRef.current.timeElapsed,
        formattedEta: stabilized.formattedEta ?? activeJobCacheRef.current.formattedEta,
        elapsedTimeSeconds: stabilized.elapsedTimeSeconds ?? activeJobCacheRef.current.elapsedTimeSeconds,
        estimatedLength: stabilized.estimatedLength ?? activeJobCacheRef.current.estimatedLength,
        estimatedWeight: stabilized.estimatedWeight ?? activeJobCacheRef.current.estimatedWeight,
      };
    } else if (
      !isPrintingOrPaused &&
      !isCompleted &&
      activeJobCacheRef.current &&
      Date.now() - activeJobCacheRef.current.lastSeen < 15_000 &&
      activeJobCacheRef.current.progress < 99
    ) {
      // Printer transiently reported idle/ready/unknown mid-print: debounce for up to 3 polls
      if (activeJobCacheRef.current.transientGraceCount < 3) {
        activeJobCacheRef.current.transientGraceCount++;
        stabilized = {
          ...stabilized,
          printerState: 'Printing',
          jobName: activeJobCacheRef.current.jobName,
          progress: activeJobCacheRef.current.progress,
          currentLayer: activeJobCacheRef.current.currentLayer,
          totalLayers: activeJobCacheRef.current.totalLayers,
          timeRemaining: activeJobCacheRef.current.timeRemaining,
          timeElapsed: activeJobCacheRef.current.timeElapsed,
          formattedEta: activeJobCacheRef.current.formattedEta,
          elapsedTimeSeconds: activeJobCacheRef.current.elapsedTimeSeconds,
          estimatedLength: activeJobCacheRef.current.estimatedLength,
          estimatedWeight: activeJobCacheRef.current.estimatedWeight,
        };
      } else {
        activeJobCacheRef.current = null;
      }
    } else if (isCompleted || /ready|idle|cancel/i.test(stateStr)) {
      activeJobCacheRef.current = null;
    }

    setStatus((prevStatus) => {
      // Merge with previous status to prevent telemetry flickering/dropout
      const coolingFan =
        stabilized.coolingFanSpeed !== undefined
          ? stabilized.coolingFanSpeed
          : stabilized.fanSpeed !== undefined
          ? stabilized.fanSpeed
          : prevStatus?.coolingFanSpeed;

      const chamberFan =
        stabilized.chamberFanSpeed !== undefined
          ? stabilized.chamberFanSpeed
          : prevStatus?.chamberFanSpeed;

      let led: boolean | undefined;
      const pendingLed = ledOverrideRef.current;
      if (pendingLed && Date.now() < pendingLed.expiresAt) {
        if (stabilized.ledState === pendingLed.value) {
          ledOverrideRef.current = null;
        }
        led = pendingLed.value;
      } else {
        ledOverrideRef.current = null;
        led = stabilized.ledState !== undefined ? stabilized.ledState : prevStatus?.ledState;
      }

      const isErrorState = /error|fail/i.test(stateStr);
      const errorCode = stabilized.errorCode ?? (isErrorState ? prevStatus?.errorCode : undefined);
      const errorMessage = stabilized.errorMessage ?? (isErrorState ? prevStatus?.errorMessage : undefined);

      const filtration =
        stabilized.filtrationMode && stabilized.filtrationMode !== 'none'
          ? stabilized.filtrationMode
          : prevStatus?.filtrationMode || stabilized.filtrationMode || 'none';

      const chamberTemp =
        stabilized.chamberTemperature !== undefined && stabilized.chamberTemperature > 0
          ? stabilized.chamberTemperature
          : prevStatus?.chamberTemperature;

      const chamberTargetTemp =
        stabilized.chamberTargetTemperature !== undefined
          ? stabilized.chamberTargetTemperature
          : prevStatus?.chamberTargetTemperature;

      const currentSpeed =
        stabilized.printSpeed !== undefined && stabilized.printSpeed > 0
          ? stabilized.printSpeed
          : prevStatus?.printSpeed || 100;

      const isPausedOrPausing = /pause/i.test(stateStr);
      // Stabilize watchdog telemetry: prevent alert dropout while printer remains paused on defect
      const effectiveWatchdog =
        stabilized.watchdog && stabilized.watchdog.online
          ? stabilized.watchdog
          : prevStatus?.watchdog?.auto_pause_triggered && isPausedOrPausing
          ? {
              ...prevStatus.watchdog,
              ...(stabilized.watchdog ? { online: stabilized.watchdog.online } : {}),
            }
          : stabilized.watchdog || prevStatus?.watchdog;

      return {
        ...prevStatus,
        ...stabilized,
        errorCode,
        errorMessage,
        watchdog: effectiveWatchdog,
        coolingFanSpeed: coolingFan,
        fanSpeed: coolingFan,
        chamberFanSpeed: chamberFan,
        ledState: led,
        filtrationMode: filtration,
        chamberTemperature: chamberTemp,
        chamberTargetTemperature: chamberTargetTemp,
        printSpeed: currentSpeed,
      };
    });
  }, []);

  // Cache features across poll updates to prevent capability flickering
  const featuresCacheRef = useRef<Map<string, PrinterFeatures>>(new Map());

  // Fetch Printer Status, Features, Station, and Spool
  const refreshStatus = useCallback(async () => {
    const currentId = activeContextIdRef.current;
    try {
      const [statusRes, featuresRes, stationRes, spoolRes] = await Promise.allSettled([
        api.getPrinterStatus(currentId || undefined),
        api.getPrinterFeatures(currentId || undefined),
        api.getMaterialStation(currentId || undefined),
        api.getActiveSpool(currentId || undefined),
      ]);

      if (statusRes.status === 'fulfilled' && statusRes.value.status) {
        applyStatusWithStabilization(statusRes.value.status);
      }
      if (featuresRes.status === 'fulfilled' && featuresRes.value.features) {
        setFeatures(featuresRes.value.features);
        if (currentId) {
          featuresCacheRef.current.set(currentId, featuresRes.value.features);
        }
      } else if (currentId && featuresCacheRef.current.has(currentId)) {
        setFeatures(featuresCacheRef.current.get(currentId)!);
      }
      if (stationRes.status === 'fulfilled' && stationRes.value.status) {
        setMaterialStation(stationRes.value.status);
      }
      if (spoolRes.status === 'fulfilled' && spoolRes.value.spool) {
        setActiveSpool(spoolRes.value.spool);
      }
    } catch {
      // Telemetry fetch failed
    }
  }, [applyStatusWithStabilization]);

  // Fetch Fleet Overview
  const refreshFleet = useCallback(async () => {
    try {
      const res = await api.getPrintersOverview();
      if (res.success && res.printers) {
        setFleetPrinters(res.printers);
      }
    } catch {
      // fleet overview error
    }
  }, []);

  // Fetch Contexts and initial active
  const refreshContexts = useCallback(async () => {
    try {
      const res = await api.getContexts();
      if (res.contexts) {
        const normalized = res.contexts.map((c: any) => ({
          ...c,
          contextId: c.contextId || c.id || c.name,
          isConnected: c.isConnected ?? c.isActive ?? true,
        }));
        setContexts(normalized);
        const resolvedActive =
          activeContextIdRef.current && normalized.some((c: any) => c.contextId === activeContextIdRef.current)
            ? activeContextIdRef.current
            : res.activeContextId || (normalized[0]?.contextId ?? null);

        if (resolvedActive) {
          setActiveContextId(resolvedActive);
          setSavedContextId(resolvedActive);
          if (res.activeContextId && resolvedActive !== res.activeContextId) {
            void api.switchContext(resolvedActive).catch(() => {});
          }
        }
      }
    } catch {
      // Context fetch failed
    }
  }, []);

  const refreshAll = useCallback(async () => {
    setIsLoading(true);
    try {
      await Promise.allSettled([refreshContexts(), refreshFleet()]);
      await refreshStatus();
    } finally {
      setIsLoading(false);
    }
  }, [refreshContexts, refreshFleet, refreshStatus]);

  // Initial load and WebSocket connection
  useEffect(() => {
    refreshAll();
    wsClient.connect();

    const unbindStatus = wsClient.onStatus((wsStatus, msgContextId) => {
      const activeId = activeContextIdRef.current;
      // Filter out WebSocket telemetry packets belonging to other printer contexts
      if (msgContextId && activeId && msgContextId !== activeId) {
        return;
      }
      applyStatusWithStabilization(wsStatus);
    });

    const unbindSpool = wsClient.onSpool((spool) => {
      setActiveSpool(spool);
    });

    const unbindConnection = wsClient.onConnection((connected) => {
      setServerConnected(connected);
      if (connected) {
        refreshAll();
      }
    });

    // Regular polling fallback every 5s if WebSocket is idle
    const pollInterval = window.setInterval(() => {
      refreshStatus();
      refreshFleet();
    }, 5000);

    return () => {
      unbindStatus();
      unbindSpool();
      unbindConnection();
      clearInterval(pollInterval);
      wsClient.disconnect();
    };
  }, [refreshAll, refreshStatus, refreshFleet]);

  // Track print completion for print history
  const activeJobTrackerRef = useRef<{
    jobName: string;
    startTime: number;
    wasPrinting: boolean;
  }>({ jobName: '', startTime: 0, wasPrinting: false });

  useEffect(() => {
    if (!status) return;
    const stateStr = (status.printerState || '').toLowerCase();
    const isPrinting = /print|busy|running/i.test(stateStr);

    if (isPrinting && status.jobName) {
      if (!activeJobTrackerRef.current.wasPrinting || activeJobTrackerRef.current.jobName !== status.jobName) {
        activeJobTrackerRef.current = {
          jobName: status.jobName,
          startTime: Date.now(),
          wasPrinting: true,
        };
      }
    } else if (activeJobTrackerRef.current.wasPrinting && !isPrinting) {
      const isCompleted = /complet|finish|done/i.test(stateStr) || status.progress >= 99;
      const isCancelled = /cancel|abort|stop/i.test(stateStr);
      const isFailed = /fail|error/i.test(stateStr);

      if (isCompleted || isCancelled || isFailed || stateStr === 'idle' || stateStr === 'ready') {
        const durationSec = Math.max(1, Math.round((Date.now() - activeJobTrackerRef.current.startTime) / 1000));
        addPrintHistoryItem({
          filename: activeJobTrackerRef.current.jobName,
          displayName: activeJobTrackerRef.current.jobName.replace(/\.(gcode|3mf|gx|g)$/i, ''),
          printerName: activeContext?.name || 'Flashforge Printer',
          contextId: activeContextId || undefined,
          startTime: new Date(activeJobTrackerRef.current.startTime).toISOString(),
          endTime: new Date().toISOString(),
          durationSeconds: durationSec,
          filamentMeters: status.estimatedLength,
          filamentGrams: status.estimatedWeight,
          layers: status.totalLayers,
          status: isCancelled ? 'cancelled' : isFailed ? 'failed' : 'completed',
        });
        activeJobTrackerRef.current.wasPrinting = false;
      }
    }
  }, [status, activeContext?.name, activeContextId]);

  // Context Switch
  const switchContext = useCallback(
    async (contextId: string): Promise<boolean> => {
      try {
        activeJobCacheRef.current = null;
        ledOverrideRef.current = null;
        if (featuresCacheRef.current.has(contextId)) {
          setFeatures(featuresCacheRef.current.get(contextId)!);
        } else {
          setFeatures(null);
        }
        setStatus(null);
        const res = await api.switchContext(contextId);
        if (res.success) {
          setActiveContextId(contextId);
          setSavedContextId(contextId);
          await refreshStatus();
          return true;
        }
      } catch {
        // failed to switch context
      }
      return false;
    },
    [refreshStatus]
  );

  // 0-based index printer switcher e.g. /printers/0, /printers/1
  const selectPrinterByIndex = useCallback(
    async (index: number): Promise<boolean> => {
      try {
        activeJobCacheRef.current = null;
        ledOverrideRef.current = null;
        const res = await api.selectPrinter(index);
        if (res.success) {
          const targetContext = contexts[index];
          if (targetContext) {
            setActiveContextId(targetContext.contextId);
            setSavedContextId(targetContext.contextId);
          }
          await refreshAll();
          return true;
        }
      } catch {
        // failed
      }
      return false;
    },
    [contexts, refreshAll]
  );

  // Actions
  const pausePrint = useCallback(async () => {
    const res = await api.pauseJob(activeContextId || undefined);
    if (res.success) await refreshStatus();
    return res.success;
  }, [activeContextId, refreshStatus]);

  const resumePrint = useCallback(async () => {
    // If watchdog was alerting/auto-paused, also dismiss the watchdog alert
    api.dismissWatchdogAlert(activeContextId || undefined).catch(() => {});
    const res = await api.resumeJob(activeContextId || undefined);
    if (res.success) {
      setStatus((prev) => {
        if (!prev || !prev.watchdog) return prev;
        return {
          ...prev,
          watchdog: {
            ...prev.watchdog,
            auto_pause_triggered: false,
            consecutive_failures: 0,
            state: prev.watchdog.state === 'alert' ? 'monitoring' : prev.watchdog.state,
          },
        };
      });
      await refreshStatus();
    }
    return res.success;
  }, [activeContextId, refreshStatus]);

  const cancelPrint = useCallback(async () => {
    const res = await api.cancelJob(activeContextId || undefined);
    if (res.success) await refreshStatus();
    return res.success;
  }, [activeContextId, refreshStatus]);

  const clearStatus = useCallback(async () => {
    const res = await api.clearStatus(activeContextId || undefined);
    if (res.success) await refreshStatus();
    return res.success;
  }, [activeContextId, refreshStatus]);

  const homeAxes = useCallback(async () => {
    const res = await api.homeAxes(activeContextId || undefined);
    return res.success;
  }, [activeContextId]);

  const setLed = useCallback(async (on: boolean) => {
    ledOverrideRef.current = { value: on, expiresAt: Date.now() + 3500 };
    setStatus((prev) => (prev ? { ...prev, ledState: on } : prev));
    try {
      const res = await api.setLed(on, activeContextId || undefined);
      if (!res.success) {
        ledOverrideRef.current = null;
        await refreshStatus();
      }
      return res.success;
    } catch {
      ledOverrideRef.current = null;
      await refreshStatus();
      return false;
    }
  }, [activeContextId, refreshStatus]);

  const setBedTemp = useCallback(
    async (temp: number) => {
      const res = await api.setBedTemp(temp, activeContextId || undefined);
      if (res.success) await refreshStatus();
      return res.success;
    },
    [activeContextId, refreshStatus]
  );

  const setExtruderTemp = useCallback(
    async (temp: number, toolIndex = 0) => {
      const res = await api.setExtruderTemp(temp, toolIndex, activeContextId || undefined);
      if (res.success) await refreshStatus();
      return res.success;
    },
    [activeContextId, refreshStatus]
  );

  const setChamberTemp = useCallback(
    async (temp: number) => {
      const res = await api.setChamberTemp(temp, activeContextId || undefined);
      if (res.success) await refreshStatus();
      return res.success;
    },
    [activeContextId, refreshStatus]
  );

  const setFiltration = useCallback(
    async (mode: 'off' | 'internal' | 'external') => {
      // Optimistically update filtration mode immediately
      const mappedMode: 'none' | 'internal' | 'external' = mode === 'off' ? 'none' : mode;
      setStatus((prev) => (prev ? { ...prev, filtrationMode: mappedMode } : prev));
      const res = await api.setFiltration(mode, activeContextId || undefined);
      if (res.success) await refreshStatus();
      return res.success;
    },
    [activeContextId, refreshStatus]
  );

  const setCoolingFanSpeed = useCallback(
    async (percent: number) => {
      const clamped = Math.max(0, Math.min(100, Math.round(percent)));
      // Optimistically update telemetry fanSpeed
      setStatus((prev) => (prev ? { ...prev, coolingFanSpeed: clamped, fanSpeed: clamped } : prev));
      try {
        const res = await api.setFanSpeed(clamped, activeContextId || undefined);
        if (res.success) {
          await refreshStatus();
          return true;
        }
      } catch {
        // Fall back to WebSocket G-code for printers with legacy TCP
      }
      if (clamped === 0) {
        return wsClient.executeGcode('M107');
      }
      const pwm = Math.round((clamped / 100) * 255);
      return wsClient.executeGcode(`M106 S${pwm}`);
    },
    [activeContextId, refreshStatus]
  );

  const setPrintSpeed = useCallback(
    async (speed: number) => {
      const clamped = Math.max(10, Math.min(300, Math.round(speed)));
      setStatus((prev) => (prev ? { ...prev, printSpeed: clamped } : prev));
      try {
        const res = await api.setPrintSpeed(clamped, activeContextId || undefined);
        if (res.success) {
          await refreshStatus();
          return true;
        }
      } catch {
        // Fallback to WebSocket G-code M220 for legacy printers
      }
      return wsClient.executeGcode(`M220 S${clamped}`);
    },
    [activeContextId, refreshStatus]
  );

  const loadSlot = useCallback(
    async (slotId: number) => {
      const res = await api.loadMaterialSlot(slotId, activeContextId || undefined);
      if (res.success) {
        setTimeout(refreshStatus, 1000);
      }
      return res.success;
    },
    [activeContextId, refreshStatus]
  );

  const unloadMaterial = useCallback(async () => {
    const res = await api.unloadMaterial(activeContextId || undefined);
    if (res.success) {
      setTimeout(refreshStatus, 1000);
    }
    return res.success;
  }, [activeContextId, refreshStatus]);

  const updateWatchdog = useCallback(
    async (config: {
      threshold?: number;
      auto_pause_enabled?: boolean;
      check_interval_sec?: number;
      consecutive_required?: number;
      alert_cooldown_sec?: number;
      watch_only_while_printing?: boolean;
    }) => {
      const res = await api.updateWatchdogConfig(config, activeContextId || undefined);
      if (res.success) await refreshStatus();
      return res.success;
    },
    [activeContextId, refreshStatus]
  );

  const dismissWatchdogAlert = useCallback(async () => {
    const res = await api.dismissWatchdogAlert(activeContextId || undefined);
    setStatus((prev) => {
      if (!prev || !prev.watchdog) return prev;
      return {
        ...prev,
        watchdog: {
          ...prev.watchdog,
          auto_pause_triggered: false,
          consecutive_failures: 0,
          state: prev.watchdog.state === 'alert' ? 'monitoring' : prev.watchdog.state,
        },
      };
    });
    await refreshStatus();
    return res.success;
  }, [activeContextId, refreshStatus]);

  const jogAxis = useCallback((axis: string, distance: number) => {
    // Relative motion G-code: G91; G1 <axis><distance> F3000; G90
    const gcode = `G91\nG1 ${axis}${distance} F3000\nG90`;
    return wsClient.executeGcode(gcode);
  }, []);

  const extrudeFilament = useCallback((amountMm: number) => {
    return wsClient.executeGcode(`G91\nG1 E${amountMm} F300\nG90`);
  }, []);

  const retractFilament = useCallback((amountMm: number) => {
    return wsClient.executeGcode(`G91\nG1 E-${amountMm} F300\nG90`);
  }, []);

  const homeSpecific = useCallback((axis: 'all' | 'xy' | 'z') => {
    const cmd = axis === 'xy' ? 'G28 X Y' : axis === 'z' ? 'G28 Z' : 'G28';
    return wsClient.executeGcode(cmd);
  }, []);

  const addPrinter = useCallback(
    async (details: {
      name: string;
      ipAddress: string;
      serialNumber?: string;
      checkCode?: string;
      printerModel?: string;
      connectNow?: boolean;
    }) => {
      const res = await api.addPrinter(details);
      await refreshAll();
      return res;
    },
    [refreshAll]
  );

  const deletePrinter = useCallback(
    async (identifier: string) => {
      const res = await api.deletePrinter(identifier);
      await refreshAll();
      return res;
    },
    [refreshAll]
  );

  return (
    <PrinterStateContext.Provider
      value={{
        contexts,
        visibleContexts,
        activeContextId,
        activeContext,
        status,
        features,
        capabilities: features?.capabilities,
        materialStation,
        activeSpool,
        fleetPrinters,
        visibleFleetPrinters,
        disabledPrinterIds,
        serverConnected,
        isLoading,
        togglePrinterDisabled,
        isPrinterDisabled,
        switchContext,
        selectPrinterByIndex,
        refreshStatus,
        refreshFleet,
        refreshAll,
        pausePrint,
        resumePrint,
        cancelPrint,
        clearStatus,
        homeAxes,
        setLed,
        setBedTemp,
        setExtruderTemp,
        setChamberTemp,
        setFiltration,
        setCoolingFanSpeed,
        setPrintSpeed,
        loadSlot,
        unloadMaterial,
        updateWatchdog,
        dismissWatchdogAlert,
        jogAxis,
        extrudeFilament,
        retractFilament,
        homeSpecific,
        addPrinter,
        deletePrinter,
      }}
    >
      {children}
    </PrinterStateContext.Provider>
  );
};

export const usePrinter = (): PrinterContextType => {
  const context = useContext(PrinterStateContext);
  if (!context) {
    throw new Error('usePrinter must be used within a PrinterProvider');
  }
  return context;
};
