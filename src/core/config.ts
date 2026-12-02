import * as path from 'path';

/** Upload modes exposed by the `CursorSFTP.uploadMode` setting. */
export type UploadMode = 'onSave' | 'always' | 'never';

export const UPLOAD_MODES: readonly UploadMode[] = ['onSave', 'always', 'never'];

/** Values read from the workspace configuration, before validation. */
export interface RawSettings {
  host?: unknown;
  port?: unknown;
  username?: unknown;
  remotePath?: unknown;
  uploadMode?: unknown;
  ignore?: unknown;
  privateKeyPath?: unknown;
  hostFingerprint?: unknown;
  connectTimeout?: unknown;
  alwaysMaxBatchSize?: unknown;
  confirmWorkspaceUpload?: unknown;
}

/** Validated settings. Secrets (password, passphrase) are never part of this object. */
export interface SftpSettings {
  host: string;
  port: number;
  username: string;
  remotePath: string;
  uploadMode: UploadMode;
  ignore: string[];
  /** Absolute path, with `~` and `${workspaceFolder}` expanded. */
  privateKeyPath?: string;
  hostFingerprint?: string;
  connectTimeoutMs: number;
  alwaysMaxBatchSize: number;
  confirmWorkspaceUpload: boolean;
}

export type ValidationResult =
  | { status: 'notConfigured'; uploadMode: UploadMode }
  | { status: 'invalid'; errors: string[]; uploadMode: UploadMode }
  | { status: 'valid'; settings: SftpSettings };

export interface ExpandContext {
  homeDir: string;
  workspaceFolder: string;
}

const FINGERPRINT_RE = /^SHA256:[A-Za-z0-9+/]{43}=?$/;
const HOST_RE = /^[A-Za-z0-9._:%[\]-]+$/;

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function readMode(value: unknown): UploadMode | undefined {
  return UPLOAD_MODES.includes(value as UploadMode) ? (value as UploadMode) : undefined;
}

/** Expands `~` and `${workspaceFolder}` in a local path setting and makes it absolute. */
export function expandLocalPath(value: string, ctx: ExpandContext): string {
  let result = value.replace(/\$\{workspaceFolder\}/g, ctx.workspaceFolder);
  if (result === '~') {
    result = ctx.homeDir;
  } else if (result.startsWith('~/') || result.startsWith('~\\')) {
    result = path.join(ctx.homeDir, result.slice(2));
  }
  return path.isAbsolute(result) ? path.normalize(result) : path.resolve(ctx.workspaceFolder, result);
}

/** Normalises an absolute POSIX remote path (removes `.`/`..` segments and a trailing slash). */
export function normalizeRemoteRoot(value: string): string {
  const normalized = path.posix.normalize(value);
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized;
}

/**
 * Validates the raw settings of one workspace folder.
 * Returns `notConfigured` when none of host / username / remotePath is set,
 * so that a workspace that does not use SFTP stays silent.
 */
export function validateSettings(raw: RawSettings, ctx: ExpandContext): ValidationResult {
  const host = str(raw.host);
  const username = str(raw.username);
  const remotePathRaw = str(raw.remotePath);
  const mode = readMode(raw.uploadMode);
  const uploadMode = mode ?? 'never';

  if (!host && !username && !remotePathRaw) {
    return { status: 'notConfigured', uploadMode };
  }

  const errors: string[] = [];

  if (!host) {
    errors.push("L'hôte (CursorSFTP.host) est vide.");
  } else if (/^[a-z]+:\/\//i.test(host)) {
    errors.push("L'hôte (CursorSFTP.host) ne doit pas contenir de protocole : indiquez seulement le nom, par ex. « example.com ».");
  } else if (!HOST_RE.test(host)) {
    errors.push(`L'hôte « ${host} » contient des caractères invalides.`);
  }

  let port = 22;
  if (raw.port !== undefined && raw.port !== null && raw.port !== '') {
    const n = typeof raw.port === 'number' ? raw.port : Number(raw.port);
    if (!Number.isInteger(n) || n < 1 || n > 65535) {
      errors.push('Le port (CursorSFTP.port) doit être un entier entre 1 et 65535.');
    } else {
      port = n;
    }
  }

  if (!username) {
    errors.push("Le nom d'utilisateur (CursorSFTP.username) est vide.");
  }

  let remotePath = '';
  if (!remotePathRaw) {
    errors.push('Le dossier distant (CursorSFTP.remotePath) est vide.');
  } else if (!remotePathRaw.startsWith('/')) {
    errors.push('Le dossier distant (CursorSFTP.remotePath) doit être un chemin absolu commençant par « / ».');
  } else if (remotePathRaw.includes('\\')) {
    errors.push('Le dossier distant (CursorSFTP.remotePath) doit utiliser des « / », pas des « \\ ».');
  } else {
    remotePath = normalizeRemoteRoot(remotePathRaw);
  }

  if (raw.uploadMode !== undefined && mode === undefined) {
    errors.push('Le mode d\'envoi (CursorSFTP.uploadMode) doit valoir « onSave », « always » ou « never ».');
  }

  const ignore: string[] = [];
  if (raw.ignore !== undefined && raw.ignore !== null) {
    if (!Array.isArray(raw.ignore)) {
      errors.push('Les chemins ignorés (CursorSFTP.ignore) doivent être une liste de motifs.');
    } else {
      for (const entry of raw.ignore) {
        const pattern = str(entry);
        if (!pattern) {
          errors.push('Les chemins ignorés (CursorSFTP.ignore) contiennent une entrée vide ou qui n\'est pas du texte.');
        } else if (pattern.startsWith('!')) {
          errors.push(`Le motif ignoré « ${pattern} » utilise une négation (!), qui n'est pas prise en charge.`);
        } else {
          ignore.push(pattern);
        }
      }
    }
  }

  let privateKeyPath: string | undefined;
  const keyRaw = str(raw.privateKeyPath);
  if (keyRaw) {
    privateKeyPath = expandLocalPath(keyRaw, ctx);
  }

  let hostFingerprint: string | undefined;
  const fpRaw = str(raw.hostFingerprint);
  if (fpRaw) {
    if (!FINGERPRINT_RE.test(fpRaw)) {
      errors.push("L'empreinte (CursorSFTP.hostFingerprint) doit avoir le format « SHA256:… » affiché par « ssh-keygen -lf ».");
    } else {
      hostFingerprint = fpRaw.replace(/=$/, '');
    }
  }

  const connectTimeout = positiveInt(raw.connectTimeout, 10, 1, 300, 'Le délai de connexion (CursorSFTP.connectTimeout)', errors);
  const alwaysMaxBatchSize = positiveInt(raw.alwaysMaxBatchSize, 20, 1, 10000, 'La taille de lot (CursorSFTP.always.maxBatchSize)', errors);
  const confirmWorkspaceUpload = typeof raw.confirmWorkspaceUpload === 'boolean' ? raw.confirmWorkspaceUpload : true;

  if (errors.length > 0) {
    return { status: 'invalid', errors, uploadMode };
  }

  return {
    status: 'valid',
    settings: {
      host,
      port,
      username,
      remotePath,
      uploadMode: mode ?? 'onSave',
      ignore,
      privateKeyPath,
      hostFingerprint,
      connectTimeoutMs: connectTimeout * 1000,
      alwaysMaxBatchSize,
      confirmWorkspaceUpload,
    },
  };
}

function positiveInt(value: unknown, fallback: number, min: number, max: number, label: string, errors: string[]): number {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    errors.push(`${label} doit être un entier entre ${min} et ${max}.`);
    return fallback;
  }
  return n;
}

/** Short human description of the target, without any secret. */
export function describeTarget(settings: Pick<SftpSettings, 'host' | 'port' | 'username' | 'remotePath'>): string {
  const port = settings.port === 22 ? '' : `:${settings.port}`;
  return `${settings.username}@${settings.host}${port}:${settings.remotePath}`;
}
