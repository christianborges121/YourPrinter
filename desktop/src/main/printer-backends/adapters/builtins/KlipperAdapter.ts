/**
 * @fileoverview Adapter definition for OpenCreator / Klipper / Moonraker printers.
 */

import type { ConnectionResult, PrinterDetails } from '@shared/types/printer.js';
import type {
  BackendInitOptions,
  PrinterModelDefinition,
  PrinterNetworkCapabilities,
} from '@shared/types/printer-backend/index.js';
import type { BasePrinterBackend } from '../../BasePrinterBackend.js';
import { KlipperBackend } from '../../KlipperBackend.js';
import type { PrinterAdapter, PrinterAdapterConnectionServices } from '../PrinterAdapter.js';

export class KlipperAdapter implements PrinterAdapter {
  public readonly networkCapabilities: PrinterNetworkCapabilities = {
    canJog: true,
    canHome: true,
    canBedLevel: true,
    supportedAxes: ['X', 'Y', 'Z'],
    hasBedHeater: true,
    maxBedTemp: 120,
    hasExtruderHeater: true,
    maxExtruderTemp: 350,
    hasChamberHeater: true,
    maxChamberTemp: 80,
    nozzleCount: 4,
    hasPartCoolingFan: true,
    hasChamberFan: true,
    hasAuxFan: false,
    hasFiltration: true,
    hasLedControl: true,
    canAdjustSpeed: true,
    canAdjustZOffset: true,
    hasCamera: true,
    hasMaterialStation: true,
    maxMaterialSlots: 4,
    canPause: true,
    canResume: true,
    canCancel: true,
  };

  public readonly definition: PrinterModelDefinition = {
    id: 'klipper',
    displayName: 'OpenCreator / Klipper (Moonraker)',
    vendor: 'Klipper / OpenCreator',
    family: 'klipper',
    defaultPort: 7125,
    requiresCheckCode: false,
    requiresSerialNumber: false,
    supportsDualAPI: false,
    customCameraSupported: true,
    canOverrideLeds: false,
    networkCapabilities: this.networkCapabilities,
  };

  public canHandle(typeName: string): boolean {
    if (!typeName) return false;
    return /klipper|moonraker|opencreator|mainsail|fluidd|kalico/i.test(typeName);
  }

  public createBackend(options: BackendInitOptions): BasePrinterBackend {
    return new KlipperBackend(options);
  }

  public async connect(
    details: PrinterDetails,
    services: PrinterAdapterConnectionServices
  ): Promise<ConnectionResult> {
    try {
      services.loadingManager.show({ message: `Connecting to ${details.Name} (Moonraker)...`, canCancel: false });

      const klipperDetails: PrinterDetails = {
        ...details,
        modelType: 'klipper',
      };

      const contextId = services.contextManager.createContext(klipperDetails);
      services.stateManager.setConnected(contextId, klipperDetails, null, null);

      const backendInitResult = await services.backendManager.initializeBackend(contextId, {
        printerDetails: klipperDetails,
        primaryClient: null,
      });

      if (!backendInitResult.success) {
        services.contextManager.removeContext(contextId);
        return { success: false, error: backendInitResult.error || 'Moonraker connection failed' };
      }

      services.contextManager.switchContext(contextId);
      services.loadingManager.showSuccess(`Connected to ${details.Name} at ${details.IPAddress}`, 4000);

      return {
        success: true,
        printerDetails: klipperDetails,
      };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
}
