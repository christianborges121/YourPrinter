/**
 * @fileoverview Discord webhook integration type definitions
 *
 * Defines type-safe interfaces for Discord webhook payloads, embeds, and service configuration.
 * These types ensure proper structure for Discord API communication and internal service configuration.
 *
 * Key Features:
 * - Discord embed structure matching Discord API specification
 * - Webhook payload format for POST requests
 * - Service configuration for Discord integration settings
 * - Type safety for embed field formatting
 *
 * @module types/discord
 */

/**
 * Discord embed field
 * Represents a single field within a Discord embed
 */
export interface DiscordEmbedField {
  /** Field name/title */
  readonly name: string;
  /** Field value/content */
  readonly value: string;
  /** Whether field should be displayed inline with other fields */
  readonly inline: boolean;
}

/**
 * Discord embed image structure
 */
export interface DiscordEmbedImage {
  /** Image URL or attachment reference */
  readonly url: string;
}

/**
 * Discord embed structure
 * Matches Discord webhook embed API specification
 */
export interface DiscordEmbed {
  /** Embed title */
  readonly title: string;
  /** Optional embed description */
  readonly description?: string;
  /** Embed color (integer representation of hex color) */
  readonly color: number;
  /** ISO 8601 timestamp */
  readonly timestamp: string;
  /** Array of embed fields */
  readonly fields: DiscordEmbedField[];
  /** Optional image shown within the embed */
  readonly image?: DiscordEmbedImage;
}

/**
 * Discord webhook POST payload
 * Structure for sending embeds to Discord webhook URL
 */
export interface DiscordWebhookPayload {
  /** Optional message text shown alongside embeds (e.g. urgent alert mentions) */
  readonly content?: string;
  /** Array of embeds (max 10 per webhook) */
  readonly embeds: DiscordEmbed[];
}

/**
 * Discord service configuration
 * Extracted from AppConfig for Discord-specific settings
 */
export interface DiscordServiceConfig {
  /** Whether Discord sync is enabled */
  readonly enabled: boolean;
  /** Whether Discord messages should include camera snapshots when available */
  readonly includeCameraSnapshots: boolean;
  /** Discord webhook URL */
  readonly webhookUrl: string;
  /** Update interval in minutes (0 = disabled) */
  readonly updateIntervalMinutes: number;
  /** Notify when a print starts */
  readonly notifyOnStart: boolean;
  /** Notify when a print pauses */
  readonly notifyOnPause: boolean;
  /** Notify when a paused print resumes */
  readonly notifyOnResume: boolean;
  /** Notify when a print stops / completes / cancels */
  readonly notifyOnStop: boolean;
  /** Notify when a printer enters an error state */
  readonly notifyOnError: boolean;
  /** Notify when the printer cools down after a print */
  readonly notifyOnCooled: boolean;
  /** Notify when AI Watchdog detects a spaghetti / print failure */
  readonly notifyOnAiAlert: boolean;
  /** Notify when AI Watchdog chamber alert resolves */
  readonly notifyOnAiResolved: boolean;
  /** Notify when AI Watchdog service starts up */
  readonly notifyOnWatchdogStartup: boolean;
  /** Progress milestone interval in percent (0 = disabled, e.g. 25 -> 25%, 50%, 75%) */
  readonly progressIntervalPercent: number;
}
