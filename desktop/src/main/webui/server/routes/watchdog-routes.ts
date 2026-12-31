/**
 * @fileoverview Express API routes for the Obico AI Watchdog integration.
 *
 * Proxies live detection telemetry, snapshots, and configuration updates
 * between the WebUI and the AI Watchdog daemon.
 */

import type { Response, Router } from 'express';
import { getDiscordNotificationService } from '../../../services/discord/index.js';
import { getWatchdogService } from '../../../services/WatchdogService.js';
import type { AuthenticatedRequest } from '../auth-middleware.js';
import type { RouteDependencies } from './route-helpers.js';

export function registerWatchdogRoutes(router: Router, deps: RouteDependencies): void {
  const watchdog = getWatchdogService();

  router.get('/watchdog/config', async (_req: AuthenticatedRequest, res: Response) => {
    try {
      const config = deps.configManager.getConfig();
      return res.json({
        success: true,
        config: {
          threshold: config.WatchdogThreshold,
          consecutive_required: config.WatchdogConsecutiveRequired,
          auto_pause_enabled: config.WatchdogAutoPauseEnabled,
          check_interval_sec: config.WatchdogCheckIntervalSec,
          alert_cooldown_sec: config.WatchdogAlertCooldownSec ?? 60,
          watch_only_while_printing: config.WatchdogOnlyWhilePrinting ?? true,
        },
      });
    } catch (e) {
      return res.status(500).json({ success: false, error: e instanceof Error ? e.message : 'Unknown error' });
    }
  });

  router.get('/watchdog/status', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const contextId = typeof req.query.contextId === 'string' ? req.query.contextId : undefined;
      const status = await watchdog.getStatus(contextId);
      return res.json({ success: true, status });
    } catch (e) {
      return res.status(500).json({ success: false, error: e instanceof Error ? e.message : 'Unknown error' });
    }
  });

  router.get('/watchdog/snapshots', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const contextId = typeof req.query.contextId === 'string' ? req.query.contextId : undefined;
      const snapshots = await watchdog.getSnapshotsList(contextId);
      return res.json({ success: true, snapshots });
    } catch (e) {
      return res.status(500).json({ success: false, error: e instanceof Error ? e.message : 'Unknown error' });
    }
  });

  router.get('/watchdog/snapshot/latest', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const contextId = typeof req.query.contextId === 'string' ? req.query.contextId : undefined;
      const result = await watchdog.getSnapshotStream('snapshot/latest', contextId);
      if (!result) {
        return res.status(404).send('No snapshot available');
      }
      res.setHeader('Content-Type', result.contentType);
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      return res.send(result.data);
    } catch {
      return res.status(500).send('Error streaming snapshot');
    }
  });

  router.get('/watchdog/snapshot/:filename', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const filename = req.params.filename;
      if (!filename || !filename.endsWith('.jpg')) {
        return res.status(400).send('Invalid filename');
      }
      const result = await watchdog.getSnapshotStream(`snapshot/${filename}`);
      if (!result) {
        return res.status(404).send('Snapshot not found');
      }
      res.setHeader('Content-Type', result.contentType);
      res.setHeader('Cache-Control', 'public, max-age=86400');
      return res.send(result.data);
    } catch {
      return res.status(500).send('Error streaming snapshot');
    }
  });

  router.post('/watchdog/config', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const body = req.body || {};
      const updates: Record<string, unknown> = {};

      if (typeof body.threshold === 'number' && !isNaN(body.threshold)) {
        updates.WatchdogThreshold = Math.max(0.01, Math.min(1.0, body.threshold));
      }
      if (typeof body.consecutive_required === 'number' && !isNaN(body.consecutive_required)) {
        updates.WatchdogConsecutiveRequired = Math.max(1, Math.min(10, Math.round(body.consecutive_required)));
      }
      if (typeof body.auto_pause_enabled === 'boolean') {
        updates.WatchdogAutoPauseEnabled = body.auto_pause_enabled;
      }
      if (typeof body.check_interval_sec === 'number' && !isNaN(body.check_interval_sec)) {
        updates.WatchdogCheckIntervalSec = Math.max(2, Math.min(300, Math.round(body.check_interval_sec)));
      }
      if (typeof body.alert_cooldown_sec === 'number' && !isNaN(body.alert_cooldown_sec)) {
        updates.WatchdogAlertCooldownSec = Math.max(10, Math.min(3600, Math.round(body.alert_cooldown_sec)));
      }
      if (typeof body.watch_only_while_printing === 'boolean') {
        updates.WatchdogOnlyWhilePrinting = body.watch_only_while_printing;
      }

      if (Object.keys(updates).length > 0) {
        await deps.configManager.updateConfig(updates);
      }

      const result = await watchdog.updateConfig(body);
      return res.json(result);
    } catch (e) {
      return res.status(500).json({ success: false, error: e instanceof Error ? e.message : 'Unknown error' });
    }
  });

  router.post('/watchdog/events', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const body = req.body || {};
      const type = body.type;
      if (type !== 'ai_alert' && type !== 'ai_resolved' && type !== 'startup') {
        return res.status(400).json({ success: false, error: 'Invalid watchdog event type' });
      }
      const delivered = await getDiscordNotificationService().notifyWatchdogEvent({
        type,
        printerName: typeof body.printerName === 'string' ? body.printerName : undefined,
        printerModel: typeof body.printerModel === 'string' ? body.printerModel : undefined,
        jobName: typeof body.jobName === 'string' ? body.jobName : undefined,
        layer: typeof body.layer === 'string' ? body.layer : undefined,
        confidence: typeof body.confidence === 'number' ? body.confidence : undefined,
        autoPaused: typeof body.autoPaused === 'boolean' ? body.autoPaused : undefined,
        printerCount: typeof body.printerCount === 'number' ? body.printerCount : undefined,
        printerNames: Array.isArray(body.printerNames)
          ? body.printerNames.filter((n: unknown): n is string => typeof n === 'string')
          : undefined,
        imageBase64: typeof body.imageBase64 === 'string' ? body.imageBase64 : undefined,
        contextId: typeof body.contextId === 'string' ? body.contextId : undefined,
      });
      return res.json({ success: true, delivered });
    } catch (e) {
      return res.status(500).json({ success: false, error: e instanceof Error ? e.message : 'Unknown error' });
    }
  });

  router.post('/watchdog/dismiss', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const contextId = typeof req.body?.contextId === 'string' ? req.body.contextId : undefined;
      const result = await watchdog.dismissAlert(contextId);
      return res.json(result);
    } catch (e) {
      return res.status(500).json({ success: false, error: e instanceof Error ? e.message : 'Unknown error' });
    }
  });
}
