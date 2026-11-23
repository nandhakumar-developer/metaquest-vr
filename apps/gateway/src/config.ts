import { createPrivateKey, X509Certificate } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import path from 'node:path';
import { config as loadDotenv } from 'dotenv';
import { z } from 'zod';
import { DEFAULT_PREVIEW_MAX_FPS, MAX_PREVIEW_FPS } from '@vrcc/protocol';

export interface GatewayConfig {
  env: 'development' | 'test' | 'production';
  host: string;
  port: number;
  adminOrigin: string;
  extraAllowedOrigins: string[];
  publicGatewayUrl: string | null;
  playerUrl: string;
  tlsCertPath: string | null;
  tlsKeyPath: string | null;
  trustProxy: boolean;
  repoRoot: string;
  dataDir: string;
  videoDir: string;
  thumbnailDir: string;
  tempDir: string;
  logDir: string;
  logLevel: string;
  heartbeatIntervalMs: number;
  offlineThresholdMs: number;
  commandTimeoutMs: number;
  pairingTtlSeconds: number;
  pairingMaxAttempts: number;
  adminSessionTtlHours: number;
  retentionDays: number;
  previewMaxFps: number;
  previewMaxJpegBytes: number;
  maxVideoUploadBytes: number;
  maxConcurrentDownloadsPerDevice: number;
  ffprobePath: string;
  ffmpegPath: string;
  ffprobeTimeoutMs: number;
  adminDistDir: string | null;
  quietLogs: boolean;
  bootstrapAdminEmail: string;
  bootstrapAdminPassword: string;
  bootstrapAdminName: string;
}

const numberFromEnv = (fallback: number, min: number, max: number) =>
  z
    .preprocess(
      (value) => (value === undefined || value === '' ? undefined : Number(value)),
      z.number().int().min(min).max(max),
    )
    .default(fallback);

const previewFpsFromEnv = () =>
  z
    .preprocess(
      (value) => {
        if (value === undefined || value === '') return undefined;
        const parsed = Number(value);
        // PREVIEW_MAX_FPS=1 was the old sample default, not a useful target.
        return parsed === 1 ? DEFAULT_PREVIEW_MAX_FPS : parsed;
      },
      z.number().int().min(5).max(MAX_PREVIEW_FPS),
    )
    .default(DEFAULT_PREVIEW_MAX_FPS);

const boolFromEnv = (fallback: boolean) =>
  z
    .preprocess((value) => {
      if (value === undefined || value === '') return undefined;
      if (typeof value === 'boolean') return value;
      return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
    }, z.boolean())
    .default(fallback);

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  GATEWAY_HOST: z.string().min(1).default('0.0.0.0'),
  GATEWAY_PORT: numberFromEnv(4000, 0, 65_535),
  ADMIN_ORIGIN: z.string().url().default('http://localhost:3000'),
  EXTRA_ALLOWED_ORIGINS: z.string().default(''),
  PUBLIC_GATEWAY_URL: z.string().default(''),
  TLS_CERT_PATH: z.string().default(''),
  TLS_KEY_PATH: z.string().default(''),
  TRUST_PROXY: boolFromEnv(false),
  DATA_DIR: z.string().default('./storage/data'),
  VIDEO_DIR: z.string().default('./storage/videos'),
  THUMBNAIL_DIR: z.string().default('./storage/thumbnails'),
  TEMP_DIR: z.string().default('./storage/temp'),
  LOG_DIR: z.string().default('./storage/logs'),
  LOG_LEVEL: z.string().default('info'),
  HEARTBEAT_INTERVAL_MS: numberFromEnv(5_000, 1_000, 60_000),
  OFFLINE_THRESHOLD_MS: numberFromEnv(18_000, 3_000, 300_000),
  COMMAND_TIMEOUT_MS: numberFromEnv(6_000, 1_000, 120_000),
  PAIRING_TTL_SECONDS: numberFromEnv(180, 30, 3_600),
  PAIRING_MAX_ATTEMPTS: numberFromEnv(5, 1, 50),
  ADMIN_SESSION_TTL_HOURS: numberFromEnv(12, 1, 24 * 30),
  RETENTION_DAYS: numberFromEnv(30, 1, 3_650),
  PREVIEW_MAX_FPS: previewFpsFromEnv(),
  PREVIEW_MAX_JPEG_BYTES: numberFromEnv(250_000, 10_000, 2_000_000),
  MAX_VIDEO_UPLOAD_BYTES: numberFromEnv(21_474_836_480, 1_048_576, 200_000_000_000),
  MAX_CONCURRENT_DOWNLOADS_PER_DEVICE: numberFromEnv(1, 1, 4),
  FFPROBE_PATH: z.string().default('ffprobe'),
  FFMPEG_PATH: z.string().default('ffmpeg'),
  FFPROBE_TIMEOUT_MS: numberFromEnv(20_000, 1_000, 120_000),
  BOOTSTRAP_ADMIN_EMAIL: z.string().default(''),
  BOOTSTRAP_ADMIN_PASSWORD: z.string().default(''),
  BOOTSTRAP_ADMIN_NAME: z.string().default(''),
});

export function findRepoRoot(start: string = process.cwd()): string {
  let current = path.resolve(start);
  for (let depth = 0; depth < 8; depth += 1) {
    const packagePath = path.join(current, 'package.json');
    if (existsSync(packagePath)) {
      try {
        const pkg = JSON.parse(readFileSync(packagePath, 'utf8')) as { workspaces?: unknown };
        if (Array.isArray(pkg.workspaces)) return current;
      } catch {
        // Keep walking.
      }
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return path.resolve(start);
}

function loadEnvironmentFiles(repoRoot: string): void {
  const candidates = [
    path.join(repoRoot, '.env'),
    path.join(repoRoot, '.env.local'),
    path.join(process.cwd(), '.env'),
  ];
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    // Existing process variables win; do not let .env override explicit config.
    loadDotenv({ path: candidate, override: false, quiet: true });
  }
}

function resolvePath(repoRoot: string, value: string): string {
  if (path.isAbsolute(value)) return value;
  return path.resolve(repoRoot, value);
}

export function normalizeOrigin(value: string): string {
  try {
    return new URL(value).origin.toLowerCase();
  } catch {
    return value.trim().replace(/\/+$/, '').toLowerCase();
  }
}

/**
 * HTTPS is required for immersive WebXR from a headset. `npm run https:setup`
 * writes a local certificate here; when it is valid we enable TLS
 * automatically so a plain `npm start` picks it up without editing `.env`.
 */
function resolveGeneratedTls(repoRoot: string): { cert: string; key: string } | null {
  const certPath = path.join(repoRoot, 'certs', 'gateway.crt');
  const keyPath = path.join(repoRoot, 'certs', 'gateway.key');
  if (!existsSync(certPath) || !existsSync(keyPath)) return null;
  try {
    const cert = new X509Certificate(readFileSync(certPath, 'utf8'));
    const key = createPrivateKey(readFileSync(keyPath, 'utf8'));
    if (!cert.checkPrivateKey(key)) {
      process.stderr.write(
        '[VRCC] Ignoring certs/gateway.*: the certificate and private key do not match.\n',
      );
      return null;
    }
    if (new Date(cert.validTo).getTime() <= Date.now()) {
      process.stderr.write(
        '[VRCC] Ignoring expired certs/gateway.crt. Run `npm run https:setup` to refresh it.\n',
      );
      return null;
    }
    return { cert: certPath, key: keyPath };
  } catch (error) {
    process.stderr.write(
      `[VRCC] Ignoring certs/gateway.*: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return null;
  }
}

export interface ConfigOverrides {
  host?: string;
  port?: number;
  env?: GatewayConfig['env'];
  dataDir?: string;
  videoDir?: string;
  thumbnailDir?: string;
  tempDir?: string;
  logDir?: string;
  adminOrigin?: string;
  publicGatewayUrl?: string | null;
  tlsCertPath?: string | null;
  tlsKeyPath?: string | null;
  adminDistDir?: string | null;
  quietLogs?: boolean;
  commandTimeoutMs?: number;
  offlineThresholdMs?: number;
  heartbeatIntervalMs?: number;
  pairingTtlSeconds?: number;
  previewMaxFps?: number;
}

export function loadConfig(overrides: ConfigOverrides = {}): GatewayConfig {
  const repoRoot = findRepoRoot();
  loadEnvironmentFiles(repoRoot);
  const parsed = envSchema.parse(process.env);

  const tlsConfiguredExplicitly =
    overrides.tlsCertPath !== undefined ||
    overrides.tlsKeyPath !== undefined ||
    Boolean(parsed.TLS_CERT_PATH) ||
    Boolean(parsed.TLS_KEY_PATH);
  const generatedTls = tlsConfiguredExplicitly ? null : resolveGeneratedTls(repoRoot);
  let tlsCertPath = tlsConfiguredExplicitly
    ? overrides.tlsCertPath !== undefined
      ? overrides.tlsCertPath
      : parsed.TLS_CERT_PATH
        ? resolvePath(repoRoot, parsed.TLS_CERT_PATH)
        : null
    : (generatedTls?.cert ?? null);
  let tlsKeyPath = tlsConfiguredExplicitly
    ? overrides.tlsKeyPath !== undefined
      ? overrides.tlsKeyPath
      : parsed.TLS_KEY_PATH
        ? resolvePath(repoRoot, parsed.TLS_KEY_PATH)
        : null
    : (generatedTls?.key ?? null);

  // A `.env` copied from another machine can point at certificate files that
  // do not exist in a fresh clone. Fall back to the generated certs/gateway.*
  // pair (created by `npm run https:setup`) or start in HTTP mode instead of
  // crashing on the first read.
  if (
    (tlsCertPath && !existsSync(tlsCertPath)) ||
    (tlsKeyPath && !existsSync(tlsKeyPath))
  ) {
    const fallbackTls = resolveGeneratedTls(repoRoot);
    if (fallbackTls) {
      process.stderr.write(
        '[VRCC] Configured TLS files were not found; using certs/gateway.* instead.\n',
      );
      tlsCertPath = fallbackTls.cert;
      tlsKeyPath = fallbackTls.key;
    } else {
      process.stderr.write(
        '[VRCC] Configured TLS certificate or key was not found. Starting without HTTPS.\n' +
          '  Run `npm run https:setup` (or clear TLS_CERT_PATH/TLS_KEY_PATH) to enable HTTPS.\n',
      );
      tlsCertPath = null;
      tlsKeyPath = null;
    }
  }

  const config: GatewayConfig = {
    env: overrides.env ?? parsed.NODE_ENV,
    host: overrides.host ?? parsed.GATEWAY_HOST,
    port: overrides.port ?? parsed.GATEWAY_PORT,
    adminOrigin: overrides.adminOrigin ?? parsed.ADMIN_ORIGIN,
    extraAllowedOrigins: parsed.EXTRA_ALLOWED_ORIGINS.split(',')
      .map((origin) => origin.trim())
      .filter(Boolean),
    publicGatewayUrl: (overrides.publicGatewayUrl ?? parsed.PUBLIC_GATEWAY_URL) || null,
    playerUrl: '',
    tlsCertPath,
    tlsKeyPath,
    trustProxy: parsed.TRUST_PROXY,
    repoRoot,
    dataDir: resolvePath(repoRoot, overrides.dataDir ?? parsed.DATA_DIR),
    videoDir: resolvePath(repoRoot, overrides.videoDir ?? parsed.VIDEO_DIR),
    thumbnailDir: resolvePath(repoRoot, overrides.thumbnailDir ?? parsed.THUMBNAIL_DIR),
    tempDir: resolvePath(repoRoot, overrides.tempDir ?? parsed.TEMP_DIR),
    logDir: resolvePath(repoRoot, overrides.logDir ?? parsed.LOG_DIR),
    logLevel: parsed.LOG_LEVEL,
    heartbeatIntervalMs: overrides.heartbeatIntervalMs ?? parsed.HEARTBEAT_INTERVAL_MS,
    offlineThresholdMs: overrides.offlineThresholdMs ?? parsed.OFFLINE_THRESHOLD_MS,
    commandTimeoutMs: overrides.commandTimeoutMs ?? parsed.COMMAND_TIMEOUT_MS,
    pairingTtlSeconds: overrides.pairingTtlSeconds ?? parsed.PAIRING_TTL_SECONDS,
    pairingMaxAttempts: parsed.PAIRING_MAX_ATTEMPTS,
    adminSessionTtlHours: parsed.ADMIN_SESSION_TTL_HOURS,
    retentionDays: parsed.RETENTION_DAYS,
    previewMaxFps: overrides.previewMaxFps ?? parsed.PREVIEW_MAX_FPS,
    previewMaxJpegBytes: parsed.PREVIEW_MAX_JPEG_BYTES,
    maxVideoUploadBytes: parsed.MAX_VIDEO_UPLOAD_BYTES,
    maxConcurrentDownloadsPerDevice: parsed.MAX_CONCURRENT_DOWNLOADS_PER_DEVICE,
    ffprobePath: parsed.FFPROBE_PATH,
    ffmpegPath: parsed.FFMPEG_PATH,
    ffprobeTimeoutMs: parsed.FFPROBE_TIMEOUT_MS,
    adminDistDir: overrides.adminDistDir ?? null,
    quietLogs: overrides.quietLogs ?? false,
    bootstrapAdminEmail: parsed.BOOTSTRAP_ADMIN_EMAIL,
    bootstrapAdminPassword: parsed.BOOTSTRAP_ADMIN_PASSWORD,
    bootstrapAdminName: parsed.BOOTSTRAP_ADMIN_NAME,
  };

  config.adminDistDir =
    overrides.adminDistDir === null
      ? null
      : overrides.adminDistDir ??
        (existsSync(path.join(repoRoot, 'apps', 'admin', 'dist', 'index.html'))
          ? path.join(repoRoot, 'apps', 'admin', 'dist')
          : null);

  config.playerUrl = `${resolveGatewayUrls(config).publicUrl.replace(/\/+$/, '')}/player/`;

  return config;
}

export function ensureDirectories(config: GatewayConfig): void {
  for (const dir of [
    config.dataDir,
    config.videoDir,
    config.thumbnailDir,
    config.tempDir,
    config.logDir,
  ]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
}

export interface LanAddress {
  address: string;
  interfaceName: string;
  family: 'IPv4';
}

export function listLanAddresses(): LanAddress[] {
  const results: LanAddress[] = [];
  const interfaces = networkInterfaces();
  for (const [interfaceName, addresses] of Object.entries(interfaces)) {
    for (const address of addresses ?? []) {
      if (address.family !== 'IPv4' || address.internal) continue;
      if (address.address.startsWith('169.254.')) continue;
      results.push({ address: address.address, interfaceName, family: 'IPv4' });
    }
  }
  return results;
}

/** Names used by virtual adapters that are never reachable from a headset. */
const VIRTUAL_INTERFACE_PATTERN =
  /(vethernet|hyper-?v|virtualbox|vmware|virtual|docker|wsl|loopback|tailscale|zerotier|nordlynx|wireguard|bluetooth|npcap|^tap\b|^tun\b)/i;

function isPrivateIpv4(address: string): boolean {
  return (
    address.startsWith('10.') ||
    address.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(address)
  );
}

/**
 * Scores a LAN address so the primary physical adapter (Wi-Fi/Ethernet) wins
 * over VirtualBox, Hyper-V, WSL, Docker, VPN, and other virtual adapters.
 * `listLanAddresses()` order comes from the OS and is not meaningful here.
 */
export function lanAddressScore(entry: LanAddress): number {
  let score = 0;
  if (VIRTUAL_INTERFACE_PATTERN.test(entry.interfaceName)) score -= 1_000;
  // VirtualBox host-only networks and Docker/WSL bridge ranges are not routable
  // from a Quest on the real LAN, even when the adapter name looks physical.
  if (/^192\.168\.56\./.test(entry.address)) score -= 500;
  if (/^172\.(1[7-9]|2\d|3[01])\./.test(entry.address)) score -= 100;
  if (/(^|\b)(wi-?fi|wlan|wireless)/i.test(entry.interfaceName)) score += 100;
  else if (/(^|\b)(ethernet|eth\d|en\d)/i.test(entry.interfaceName)) score += 80;
  if (isPrivateIpv4(entry.address)) score += 20;
  return score;
}

export function listRankedLanAddresses(): LanAddress[] {
  return [...listLanAddresses()].sort((a, b) => lanAddressScore(b) - lanAddressScore(a));
}

function isIpv4Literal(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
}

function isLoopbackHost(host: string): boolean {
  return host === 'localhost' || host === '::1' || host.startsWith('127.');
}

/**
 * A configured PUBLIC_GATEWAY_URL that points at a private IPv4 address which
 * this PC no longer owns is almost always a stale DHCP address. Reporting it as
 * stale lets the gateway fall back to the live LAN address instead of handing
 * out a player URL and QR code that no headset can reach.
 */
function isStaleConfiguredUrl(configured: string, lanAddresses: string[]): boolean {
  // Inside a container, network interfaces only show the virtual container bridge
  // (e.g. 172.18.0.x), so the host PC's actual LAN IP is not in lanAddresses.
  if (process.env.DOCKER || existsSync('/.dockerenv')) return false;
  let host: string;
  try {
    host = new URL(configured).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return false;
  }
  if (!isIpv4Literal(host) || !isPrivateIpv4(host) || isLoopbackHost(host)) return false;
  return !lanAddresses.includes(host);
}

async function lookupWithTimeout(host: string, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      lookup(host).then(() => undefined),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('DNS lookup timed out')), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * A hostname in PUBLIC_GATEWAY_URL only works when the headset can resolve it.
 * Special-use names such as `vrcc.home.arpa` are not resolved unless the router
 * (or a local DNS server) defines them, which makes the player URL fail on a
 * Quest even though the gateway is healthy. Fall back to the detected LAN
 * address when the configured hostname does not resolve from this PC.
 */
export async function applyConfiguredHostFallback(config: GatewayConfig): Promise<void> {
  const configured = config.publicGatewayUrl?.replace(/\/+$/, '');
  if (!configured) return;
  let host: string;
  try {
    host = new URL(configured).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return;
  }
  if (isIpv4Literal(host) || isLoopbackHost(host) || host.includes(':')) return;

  try {
    await lookupWithTimeout(host, 2_000);
  } catch (error) {
    config.publicGatewayUrl = null;
    config.playerUrl = `${resolveGatewayUrls(config).publicUrl.replace(/\/+$/, '')}/player/`;
    process.stderr.write(
      `[VRCC] PUBLIC_GATEWAY_URL host "${host}" does not resolve from this PC ` +
        `(${error instanceof Error ? error.message : String(error)}).\n` +
        `  Falling back to the detected LAN address: ${config.playerUrl}\n` +
        `  To keep ${host}, add a router/local DNS entry that maps it to this PC, ` +
        'then restart the gateway.\n',
    );
  }
}

export interface ResolvedGatewayUrls {
  publicUrl: string;
  wsUrl: string;
  lanAddresses: string[];
  secure: boolean;
  /** Human-readable warnings about configuration that was ignored or corrected. */
  warnings: string[];
}

export function resolveGatewayUrls(config: GatewayConfig): ResolvedGatewayUrls {
  const secure = Boolean(config.tlsCertPath && config.tlsKeyPath);
  const protocol = secure ? 'https' : 'http';
  const wsProtocol = secure ? 'wss' : 'ws';
  const lanAddresses = listRankedLanAddresses().map((entry) => entry.address);
  const detectedUrl = `${protocol}://${lanAddresses[0] ?? 'localhost'}:${config.port}`;
  const warnings: string[] = [];

  let publicUrl = detectedUrl;
  const configured = config.publicGatewayUrl?.replace(/\/+$/, '');
  if (configured) {
    const configuredIsHttps = configured.toLowerCase().startsWith('https://');
    if (configuredIsHttps !== secure) {
      warnings.push(
        `PUBLIC_GATEWAY_URL is set to ${configured}, but the gateway is running ` +
          `${secure ? 'with' : 'without'} HTTPS. Falling back to ${detectedUrl}. ` +
          (secure
            ? 'Use an https:// PUBLIC_GATEWAY_URL or leave it blank.'
            : 'Run `npm run https:setup` or use an http:// PUBLIC_GATEWAY_URL.'),
      );
    } else if (isStaleConfiguredUrl(configured, lanAddresses)) {
      warnings.push(
        `PUBLIC_GATEWAY_URL is set to ${configured}, but this PC does not currently own that ` +
          `address. Falling back to ${detectedUrl}. Update .env, or leave PUBLIC_GATEWAY_URL ` +
          `blank to always auto-detect the LAN address.`,
      );
    } else {
      publicUrl = configured;
    }
  }

  const wsUrl = `${wsProtocol}://${new URL(publicUrl).host}/ws`;
  return { publicUrl, wsUrl, lanAddresses, secure, warnings };
}

/**
 * Checks whether a TLS certificate lists `host` in its subject alternative
 * names. A LAN address that changed after the certificate was generated causes
 * a name-mismatch warning on the headset, so startup reports it explicitly.
 */
export function tlsCertificateCoversHost(certPath: string, host: string): boolean {
  try {
    const certificate = new X509Certificate(readFileSync(certPath));
    const normalizedHost = host.toLowerCase().replace(/^\[|\]$/g, '');
    for (const entry of (certificate.subjectAltName ?? '').split(',')) {
      const value = entry.trim();
      if (value.toLowerCase().startsWith('dns:')) {
        if (value.slice(4).trim().toLowerCase() === normalizedHost) return true;
      } else if (value.toLowerCase().startsWith('ip address:')) {
        if (value.slice(11).trim().toLowerCase() === normalizedHost) return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}
