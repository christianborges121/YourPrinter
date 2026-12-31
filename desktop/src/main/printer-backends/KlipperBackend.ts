/**
 * @fileoverview Moonraker / Klipper backend implementation (supports OpenCreator, Mainsail, Fluidd).
 *
 * Communicates with Moonraker HTTP REST API (default port 7125) for live telemetry,
 * multi-toolhead / AFC filament status, chamber/bed/extruder control, job control,
 * LED control, and webcam stream discovery.
 */

import type {
  BackendInitOptions,
  CommandResult,
  GCodeCommandResult,
  JobListResult,
  JobOperationParams,
  JobStartResult,
  MaterialSlot,
  MaterialStationStatus,
  PrinterFeatureSet,
  StatusResult,
} from '@shared/types/printer-backend/index.js';
import { BasePrinterBackend } from './BasePrinterBackend.js';

const DEFAULT_MOONRAKER_PORT = 7125;

export class KlipperBackend extends BasePrinterBackend {
  private readonly baseUrl: string;
  private extruderObjects: string[] = ['extruder'];
  private chamberHeaterObject: string | null = null;
  private partFanObject: string | null = null;
  private chamberFanObject: string | null = null;
  private ledObject: string | null = null;
  private ledChannelCount = 4;
  private afcLaneObjects: string[] = [];
  private cachedMaterialStation: MaterialStationStatus | null = null;
  private cachedMetadata: { filename: string; estimatedTimeSec: number; fetchedAt: number } | null = null;

  constructor(options: BackendInitOptions) {
    super(options);
    const port = (options.printerDetails as { httpPort?: number }).httpPort || DEFAULT_MOONRAKER_PORT;
    this.baseUrl = `http://${this.ipAddress}:${port}`;
  }

  protected override async validatePrimaryClient(): Promise<void> {
    // Klipper/Moonraker uses HTTP REST API rather than FlashForge ff-api clients
  }

  protected async initializeBackend(): Promise<void> {
    if (!this.ipAddress) {
      throw new Error('KlipperBackend requires an IP address');
    }

    // Verify Moonraker is reachable
    const infoResp = await this.fetchJson<{ result?: { state?: string; hostname?: string } }>('/printer/info', 3000);
    if (!infoResp?.result) {
      throw new Error(`Moonraker unreachable at ${this.baseUrl}`);
    }

    // Discover Klipper objects dynamically (multi-toolhead, chamber heater, fans, LEDs, AFC lanes)
    try {
      const listResp = await this.fetchJson<{ result?: { objects?: string[] } }>('/printer/objects/list', 3000);
      const objects = listResp?.result?.objects ?? [];

      const extruders = objects
        .filter((o) => /^extruder\d*$/.test(o))
        .sort((a, b) => {
          const idxA = a === 'extruder' ? 0 : parseInt(a.replace('extruder', ''), 10);
          const idxB = b === 'extruder' ? 0 : parseInt(b.replace('extruder', ''), 10);
          return idxA - idxB;
        });
      if (extruders.length > 0) {
        this.extruderObjects = extruders;
      }

      this.chamberHeaterObject =
        objects.find((o) => o === 'heater_generic chamber_heater') ||
        objects.find((o) => /^heater_generic .*chamber/i.test(o)) ||
        null;

      this.partFanObject =
        objects.find((o) => o === 'fan_generic fanM106') ||
        objects.find((o) => o === 'fan') ||
        objects.find((o) => /^fan_generic .*part/i.test(o)) ||
        null;

      this.chamberFanObject =
        objects.find((o) => o === 'fan_generic chamber_fan') ||
        objects.find((o) => /^fan_generic .*chamber_fan/i.test(o)) ||
        null;

      this.ledObject =
        objects.find((o) => o === 'led chamber_led') ||
        objects.find((o) => /^led\s+/i.test(o)) ||
        null;

      this.afcLaneObjects = objects
        .filter((o) => /^AFC_lane\s+/i.test(o))
        .sort();
    } catch (err) {
      console.warn('[KlipperBackend] Failed to enumerate Moonraker objects, using defaults:', err);
    }

    // Discover camera stream URL from Moonraker webcams list
    try {
      const camResp = await this.fetchJson<{
        result?: { webcams?: Array<{ enabled?: boolean; stream_url?: string }> };
      }>('/server/webcams/list', 2500);
      const webcams = camResp?.result?.webcams ?? [];
      const enabledCam = webcams.find((w) => w.enabled !== false && w.stream_url) || webcams.find((w) => w.stream_url);
      if (enabledCam?.stream_url) {
        const rawUrl = enabledCam.stream_url;
        this.oemCameraStreamUrl = rawUrl.startsWith('http')
          ? rawUrl
          : `http://${this.ipAddress}${rawUrl.startsWith('/') ? '' : '/'}${rawUrl}`;
      }
    } catch {
      // Fallback to standard OpenCreator / Crowsnest mjpeg port 8080
    }

    if (!this.oemCameraStreamUrl) {
      this.oemCameraStreamUrl = `http://${this.ipAddress}:8080/?action=stream`;
    }
    this.fallbackCameraStreamUrl = this.oemCameraStreamUrl;

    this.connected = true;
    this.rebuildFeatureSet();
  }

  private async fetchJson<T>(path: string, timeoutMs = 4000, init?: RequestInit): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await fetch(`${this.baseUrl}${path}`, {
        ...init,
        signal: controller.signal,
      });
      if (!resp.ok) {
        throw new Error(`Moonraker ${path} returned HTTP ${resp.status}`);
      }
      return (await resp.json()) as T;
    } finally {
      clearTimeout(timer);
    }
  }

  private mapMoonrakerState(rawState: unknown): string {
    const s = typeof rawState === 'string' ? rawState.toLowerCase().trim() : '';
    switch (s) {
      case 'printing':
        return 'Printing';
      case 'paused':
        return 'Paused';
      case 'complete':
        return 'Completed';
      case 'cancelled':
      case 'canceled':
        return 'Cancelled';
      case 'error':
        return 'Error';
      case 'standby':
      case 'ready':
      default:
        return 'Ready';
    }
  }

  private async getEstimatedPrintTimeSec(filename: string): Promise<number> {
    const now = Date.now();
    if (
      this.cachedMetadata &&
      this.cachedMetadata.filename === filename &&
      now - this.cachedMetadata.fetchedAt < 300_000
    ) {
      return this.cachedMetadata.estimatedTimeSec;
    }

    try {
      const meta = await this.fetchJson<{ result?: { estimated_time?: number } }>(
        `/server/files/metadata?filename=${encodeURIComponent(filename)}`,
        2500
      );
      const est = Number(meta?.result?.estimated_time || 0);
      this.cachedMetadata = { filename, estimatedTimeSec: est, fetchedAt: now };
      return est;
    } catch {
      return 0;
    }
  }

  public async getPrinterStatus(): Promise<StatusResult> {
    try {
      const queryObjects = [
        'heater_bed',
        'toolhead',
        'print_stats',
        'display_status',
        'virtual_sdcard',
        'gcode_move',
        ...this.extruderObjects,
        ...(this.chamberHeaterObject ? [this.chamberHeaterObject] : []),
        ...(this.partFanObject ? [this.partFanObject] : []),
        ...(this.chamberFanObject ? [this.chamberFanObject] : []),
        ...(this.ledObject ? [this.ledObject] : []),
        ...this.afcLaneObjects,
      ];

      const queryString = queryObjects.map((o) => encodeURIComponent(o)).join('&');
      const data = await this.fetchJson<{ result?: { status?: Record<string, any> } }>(
        `/printer/objects/query?${queryString}`,
        4000
      );

      const s = data?.result?.status ?? {};
      const printStats = s.print_stats ?? {};
      const displayStatus = s.display_status ?? {};
      const virtualSd = s.virtual_sdcard ?? {};
      const toolhead = s.toolhead ?? {};
      const gcodeMove = s.gcode_move ?? {};
      const bed = s.heater_bed ?? {};

      const printerState = this.mapMoonrakerState(printStats.state);
      const isCompleted = printerState === 'Completed';
      const isError = printerState === 'Error';

      const activeExtruderKey =
        typeof toolhead.extruder === 'string' && s[toolhead.extruder] ? toolhead.extruder : this.extruderObjects[0];
      const activeExtruder = s[activeExtruderKey] ?? {};

      const toolTemps = this.extruderObjects.map((key) => Number(s[key]?.temperature ?? 0));
      const toolTargetTemps = this.extruderObjects.map((key) => Number(s[key]?.target ?? 0));

      const chamber = this.chamberHeaterObject ? s[this.chamberHeaterObject] : undefined;
      const partFan = this.partFanObject ? s[this.partFanObject] : undefined;
      const chamberFan = this.chamberFanObject ? s[this.chamberFanObject] : undefined;
      const ledData = this.ledObject ? s[this.ledObject] : undefined;

      let ledState: boolean | undefined;
      if (ledData && Array.isArray(ledData.color_data) && Array.isArray(ledData.color_data[0])) {
        const channels = ledData.color_data[0] as number[];
        this.ledChannelCount = channels.length || 4;
        ledState = channels.some((c) => Number(c) > 0);
      }

      const rawRatio = Number(displayStatus.progress ?? virtualSd.progress ?? 0);
      const progress = isCompleted
        ? 100
        : Math.min(99, Math.max(0, Math.round(rawRatio * 100)));

      const currentJob =
        typeof printStats.filename === 'string' && printStats.filename.trim().length > 0
          ? printStats.filename.trim()
          : undefined;

      const printDuration = Math.round(Number(printStats.print_duration ?? 0));
      let remainingTime: number | undefined;

      if ((printerState === 'Printing' || printerState === 'Paused') && currentJob) {
        const estSec = await this.getEstimatedPrintTimeSec(currentJob);
        let remSec = 0;
        if (estSec > 0) {
          remSec = Math.max(0, estSec - printDuration);
        } else if (rawRatio > 0.02 && printDuration > 15) {
          remSec = Math.max(0, printDuration / rawRatio - printDuration);
        }
        if (remSec > 0) {
          remainingTime = Math.round(remSec / 60);
        }
      }

      const info = printStats.info ?? {};
      const currentLayer = typeof info.current_layer === 'number' && info.current_layer > 0 ? info.current_layer : undefined;
      const totalLayers = typeof info.total_layer === 'number' && info.total_layer > 0 ? info.total_layer : undefined;
      const layerProgress =
        currentLayer && totalLayers ? Math.min(100, Math.round((currentLayer / totalLayers) * 100)) : 0;

      // Update material station / multi-toolhead state
      this.updateMaterialStationCache(s, activeExtruderKey);

      this.lastStatusUpdate = new Date();
      this.connected = true;

      const statusPayload: Record<string, unknown> = {
        printerState,
        ...(isError && printStats.message ? { errorMessage: String(printStats.message) } : {}),
        bedTemperature: Number(bed.temperature ?? 0),
        bedTargetTemperature: Number(bed.target ?? 0),
        nozzleTemperature: Number(activeExtruder.temperature ?? 0),
        nozzleTargetTemperature: Number(activeExtruder.target ?? 0),
        ...(chamber
          ? {
              chamberTemperature: Number(chamber.temperature ?? 0),
              chamberTargetTemperature: Number(chamber.target ?? 0),
            }
          : {}),
        toolTemps,
        toolTargetTemps,
        nozzleCnt: this.extruderObjects.length,
        progress,
        layerProgress,
        currentJob,
        remainingTime,
        printDuration,
        currentLayer,
        totalLayers,
        coolingFanSpeed: partFan ? Math.round(Number(partFan.speed ?? 0) * 100) : 0,
        chamberFanSpeed: chamberFan ? Math.round(Number(chamberFan.speed ?? 0) * 100) : 0,
        printSpeed: Math.round(Number(gcodeMove.speed_factor ?? 1) * 100),
        ...(ledState !== undefined ? { ledState } : {}),
        nozzleSize: `${Number(activeExtruder.nozzle_diameter ?? 0.4)}mm`,
      };

      return {
        success: true,
        status: statusPayload as StatusResult['status'],
        timestamp: new Date(),
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        status: {
          printerState: 'Ready',
          bedTemperature: 0,
          bedTargetTemperature: 0,
          nozzleTemperature: 0,
          nozzleTargetTemperature: 0,
          progress: 0,
        },
        timestamp: new Date(),
      };
    }
  }

  private updateMaterialStationCache(statusMap: Record<string, any>, activeExtruderKey: string): void {
    if (this.extruderObjects.length <= 1 && this.afcLaneObjects.length === 0) {
      return;
    }

    const activeIdx = Math.max(0, this.extruderObjects.indexOf(activeExtruderKey));
    const slots: MaterialSlot[] = this.extruderObjects.map((extKey, idx) => {
      const afcKey = this.afcLaneObjects[idx];
      const afc = afcKey ? statusMap[afcKey] : undefined;
      const isEmpty = afc && typeof afc.load === 'boolean' ? !afc.load : false;
      return {
        slotId: idx + 1,
        isEmpty,
        materialType: (afc?.material as string) || 'PLA',
        materialColor: (afc?.color as string) || null,
        isActive: idx === activeIdx,
      };
    });

    this.cachedMaterialStation = {
      connected: true,
      slots,
      activeSlot: activeIdx + 1,
      errorMessage: null,
      lastUpdate: new Date(),
    };
  }

  public async executeGCodeCommand(command: string): Promise<GCodeCommandResult> {
    try {
      await this.fetchJson('/printer/gcode/script', 6000, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ script: command }),
      });
      return { success: true, command, executedAt: new Date() };
    } catch (error) {
      return {
        success: false,
        command,
        error: error instanceof Error ? error.message : String(error),
        executedAt: new Date(),
      };
    }
  }

  public async pauseJob(): Promise<CommandResult> {
    try {
      await this.fetchJson('/printer/print/pause', 5000, { method: 'POST' });
      return { success: true };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  public async resumeJob(): Promise<CommandResult> {
    try {
      await this.fetchJson('/printer/print/resume', 5000, { method: 'POST' });
      return { success: true };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  public async cancelJob(): Promise<CommandResult> {
    try {
      await this.fetchJson('/printer/print/cancel', 5000, { method: 'POST' });
      return { success: true };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  public override async clearStatus(): Promise<boolean> {
    const res = await this.executeGCodeCommand('SDCARD_RESET_FILE');
    return res.success;
  }

  public async setLedEnabled(enabled: boolean): Promise<CommandResult> {
    const ledName = this.ledObject ? this.ledObject.replace(/^led\s+/i, '') : 'chamber_led';
    const val = enabled ? 1 : 0;
    const script =
      this.ledChannelCount >= 4
        ? `SET_LED LED=${ledName} RED=${val} GREEN=${val} BLUE=${val} WHITE=${val}`
        : `SET_LED LED=${ledName} RED=${val} GREEN=${val} BLUE=${val}`;
    const res = await this.executeGCodeCommand(script);
    return { success: res.success, error: res.error };
  }

  public async setPrintSpeed(speedPercent: number): Promise<boolean> {
    const clamped = Math.max(10, Math.min(300, Math.round(speedPercent)));
    const res = await this.executeGCodeCommand(`M220 S${clamped}`);
    return res.success;
  }

  public async getLocalJobs(): Promise<JobListResult> {
    try {
      const resp = await this.fetchJson<{
        result?: Array<{ path?: string; size?: number; modified?: number }>;
      }>('/server/files/list?root=gcodes', 5000);
      const jobs = (resp?.result ?? []).map((item) => ({
        fileName: item.path || '',
        displayName: item.path || '',
        fileSize: item.size,
      }));
      return { success: true, jobs, totalCount: jobs.length, source: 'local' };
    } catch (error) {
      return {
        success: false,
        jobs: [],
        totalCount: 0,
        source: 'local',
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  public async getRecentJobs(): Promise<JobListResult> {
    return this.getLocalJobs();
  }

  public async startJob(params: JobOperationParams): Promise<JobStartResult> {
    try {
      await this.fetchJson('/printer/print/start', 5000, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: params.fileName }),
      });
      return { success: true, fileName: params.fileName, startedAt: new Date() };
    } catch (error) {
      return {
        success: false,
        fileName: params.fileName,
        error: error instanceof Error ? error.message : String(error),
        startedAt: new Date(),
      };
    }
  }

  public getMaterialStationStatus(): MaterialStationStatus | null {
    return this.cachedMaterialStation;
  }

  public async getModelPreview(): Promise<string | null> {
    return null;
  }

  public async getJobThumbnail(_fileName: string): Promise<string | null> {
    return null;
  }

  protected getBaseFeatures(): PrinterFeatureSet {
    return {
      camera: {
        oemStreamUrl: this.oemCameraStreamUrl,
        fallbackStreamUrl: this.fallbackCameraStreamUrl,
        customUrl: this.customCameraUrl || null,
        customEnabled: this.customCameraEnabled,
      },
      ledControl: {
        builtin: Boolean(this.ledObject),
        customControlEnabled: false,
        usesLegacyAPI: false,
      },
      filtration: {
        available: Boolean(this.chamberFanObject),
        controllable: Boolean(this.chamberFanObject),
        reason: this.chamberFanObject ? undefined : 'No chamber fan configured',
      },
      gcodeCommands: {
        available: true,
        usesLegacyAPI: false,
        supportedCommands: this.getSupportedGCodeCommands(),
      },
      statusMonitoring: {
        available: true,
        usesLegacyAPI: false,
        supportedMetrics: ['temperatures', 'progress', 'layers', 'fans'],
      },
      jobManagement: {
        localJobs: true,
        recentJobs: true,
        uploadJobs: false,
        startJobs: true,
        pauseResume: true,
        cancelJobs: true,
        usesLegacyAPI: false,
      },
      materialStation: {
        available: this.extruderObjects.length > 1 || this.afcLaneObjects.length > 0,
        slotCount: this.getMaterialStationSlotCount(),
        perSlotInfo: true,
        materialDetection: this.afcLaneObjects.length > 0,
      },
    };
  }

  protected supportsNewAPI(): boolean {
    return true;
  }

  protected supportsCustomLEDControl(): boolean {
    return false;
  }

  protected supportsMaterialStation(): boolean {
    return this.extruderObjects.length > 1 || this.afcLaneObjects.length > 0;
  }

  protected supportsLocalJobs(): boolean {
    return true;
  }

  protected supportsRecentJobs(): boolean {
    return true;
  }

  protected supportsUploadJobs(): boolean {
    return false;
  }

  protected supportsStartJobs(): boolean {
    return true;
  }

  protected getSupportedGCodeCommands(): readonly string[] {
    return ['M104', 'M140', 'M141', 'M106', 'M220', 'G28', 'SET_LED', 'SDCARD_RESET_FILE'];
  }

  protected getMaterialStationSlotCount(): number {
    return Math.max(this.extruderObjects.length, this.afcLaneObjects.length);
  }
}
