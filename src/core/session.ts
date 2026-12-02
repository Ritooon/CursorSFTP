import { promises as fs } from 'fs';
import * as path from 'path';
import { describeTarget, SftpSettings, ValidationResult } from './config';
import { CancelledError, describeError, isConnectionLost, SettingsError, UnknownHostKeyError } from './errors';
import { IgnoreMatcher } from './ignore';
import { remoteParentDirs, toRelativePosix, toRemotePath } from './paths';
import { SerialQueue } from './serialQueue';
import { ConnectOptions, HostKeyStatus, RemoteConnection, SftpConnection } from './sftpConnection';
import { collectFiles, WalkCancelledError } from './walk';

export type ConnectionState = 'disconnected' | 'connecting' | 'connected' | 'error';

export interface Logger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface Credentials {
  password?: string;
  passphrase?: string;
}

/** Everything the session needs from its host (VS Code, or a test). */
export interface SessionHost {
  readonly rootPath: string;
  getSettings(): ValidationResult;
  /**
   * Returns the secrets that are needed. When `interactive` is true the host may
   * ask the user; otherwise it must throw `MissingSecretError` if a secret is missing.
   */
  getCredentials(need: { password: boolean; passphrase: boolean }, interactive: boolean): Promise<Credentials>;
  checkHostKey(host: string, port: number, fingerprint: string, expected: string | undefined): HostKeyStatus;
  /** Asks the user whether to trust a new server. Only called for interactive operations. */
  confirmHostKey(host: string, port: number, fingerprint: string): Promise<boolean>;
  /** Lets the host redact secrets from the log once they are known. */
  registerSecrets(secrets: Credentials): void;
  log: Logger;
  connect?: (options: ConnectOptions) => Promise<RemoteConnection>;
  readFile?: (file: string) => Promise<Buffer>;
}

export interface UploadOptions {
  /** Ask the user for missing secrets / unknown host keys. */
  interactive: boolean;
  /** Upload even if the file did not change since its last upload. */
  force: boolean;
  signal?: AbortSignal;
}

export type FileUploadResult = 'uploaded' | 'unchanged' | 'ignored' | 'outside' | 'notAFile';

export interface WorkspaceUploadProgress {
  done: number;
  total: number;
  current?: string;
}

export interface WorkspaceUploadResult {
  total: number;
  uploaded: number;
  failed: { path: string; message: string }[];
  skippedLinks: string[];
  cancelled: boolean;
  /** Set when the upload stopped early because the connection could not be restored. */
  aborted?: string;
}

interface FileSignature {
  size: number;
  mtimeMs: number;
}

/**
 * The SFTP session of one workspace folder: one connection, one transfer at a time.
 * Free of any VS Code import so that it can be tested against a real SFTP server.
 */
export class SftpSession {
  private connection: RemoteConnection | undefined;
  private connecting: Promise<RemoteConnection> | undefined;
  private readonly queue = new SerialQueue();
  private readonly createdDirs = new Set<string>();
  private readonly uploadedSignatures = new Map<string, FileSignature>();
  private readonly stateListeners = new Set<(state: ConnectionState) => void>();
  private readonly activeControllers = new Set<AbortController>();
  private currentState: ConnectionState = 'disconnected';
  private lastErrorMessage: string | undefined;
  private disposed = false;
  private workspaceUploadRunning = false;

  constructor(private readonly host: SessionHost) {}

  get state(): ConnectionState {
    return this.currentState;
  }

  get lastError(): string | undefined {
    return this.lastErrorMessage;
  }

  get isWorkspaceUploadRunning(): boolean {
    return this.workspaceUploadRunning;
  }

  get pendingUploads(): number {
    return this.queue.pendingCount;
  }

  onStateChange(listener: (state: ConnectionState) => void): { dispose(): void } {
    this.stateListeners.add(listener);
    return { dispose: () => this.stateListeners.delete(listener) };
  }

  /** Returns validated settings or throws a `SettingsError`. */
  requireSettings(): SftpSettings {
    const result = this.host.getSettings();
    if (result.status === 'valid') {
      return result.settings;
    }
    throw new SettingsError(result.status === 'invalid' ? result.errors : []);
  }

  /** Forgets cached state after a settings change and closes the connection. */
  resetAfterSettingsChange(): void {
    this.uploadedSignatures.clear();
    this.closeConnection();
    this.lastErrorMessage = undefined;
    this.setState('disconnected');
  }

  /** Opens the connection and checks that the remote folder exists. Serialized with transfers. */
  testConnection(): Promise<{ target: string; remoteRootExists: boolean }> {
    return this.queue.run(async () => {
      const settings = this.requireSettings();
      this.closeConnection();
      const conn = await this.ensureConnected(settings, true);
      let remoteRootExists = true;
      try {
        const stats = await conn.stat(settings.remotePath);
        remoteRootExists = stats.isDirectory();
      } catch {
        remoteRootExists = false;
      }
      return { target: describeTarget(settings), remoteRootExists };
    });
  }

  disconnect(): Promise<void> {
    this.abortAll();
    return this.queue.run(async () => {
      this.closeConnection();
      this.lastErrorMessage = undefined;
      this.setState('disconnected');
    });
  }

  /**
   * Queues the upload of one file (automatic uploads). Saving the same file again while it
   * is waiting does not queue a second upload. Errors are reported through `onError`.
   */
  enqueueFile(absPath: string, onDone: (result: FileUploadResult, rel: string) => void, onError: (err: unknown, rel: string) => void): boolean {
    const rel = toRelativePosix(this.host.rootPath, absPath);
    if (!rel) {
      return false;
    }
    return this.queue.enqueue(
      rel,
      async () => {
        const result = await this.uploadOne(absPath, { interactive: false, force: false });
        onDone(result, rel);
      },
      (err) => onError(err, rel),
    );
  }

  /** Uploads one file right away (manual command), after anything already queued. */
  uploadFile(absPath: string, options: UploadOptions): Promise<FileUploadResult> {
    return this.queue.run(() => this.uploadOne(absPath, options));
  }

  /** True when the path is inside the folder and not ignored. */
  isUploadable(absPath: string, settings: SftpSettings): boolean {
    const rel = toRelativePosix(this.host.rootPath, absPath);
    return rel !== undefined && !new IgnoreMatcher(settings.ignore).isIgnored(rel);
  }

  /** Lists the files a workspace upload would send. */
  async listWorkspaceFiles(isCancelled?: () => boolean): Promise<{ files: string[]; skippedLinks: string[] }> {
    const settings = this.requireSettings();
    const matcher = new IgnoreMatcher(settings.ignore);
    return collectFiles(this.host.rootPath, { isIgnored: (rel) => matcher.isIgnored(rel), isCancelled });
  }

  /**
   * Uploads every non-ignored file of the folder, one at a time.
   * Individual failures are collected; a lost connection is retried once, then the upload stops.
   */
  async uploadWorkspace(
    files: string[] | undefined,
    onProgress: (progress: WorkspaceUploadProgress) => void,
    signal?: AbortSignal,
  ): Promise<WorkspaceUploadResult> {
    if (this.workspaceUploadRunning) {
      throw new Error('Un envoi du workspace est déjà en cours pour ce dossier.');
    }
    this.workspaceUploadRunning = true;
    const controller = this.trackController(signal);
    try {
      return await this.queue.run(async () => {
        const settings = this.requireSettings();
        let skippedLinks: string[] = [];
        let list = files;
        if (!list) {
          try {
            const walked = await this.listWorkspaceFiles(() => controller.signal.aborted);
            list = walked.files;
            skippedLinks = walked.skippedLinks;
          } catch (err) {
            if (err instanceof WalkCancelledError) {
              return { total: 0, uploaded: 0, failed: [], skippedLinks, cancelled: true };
            }
            throw err;
          }
        }
        const result: WorkspaceUploadResult = { total: list.length, uploaded: 0, failed: [], skippedLinks, cancelled: false };
        onProgress({ done: 0, total: list.length });
        await this.ensureConnected(settings, true, controller.signal);

        for (let i = 0; i < list.length; i++) {
          if (controller.signal.aborted || this.disposed) {
            result.cancelled = true;
            break;
          }
          const rel = list[i];
          onProgress({ done: i, total: list.length, current: rel });
          try {
            await this.transfer(settings, rel, true, controller.signal);
            result.uploaded++;
          } catch (err) {
            if (err instanceof CancelledError || controller.signal.aborted) {
              result.cancelled = true;
              break;
            }
            if (isFatal(err)) {
              result.aborted = describeError(err);
              this.host.log.error(`Envoi du workspace interrompu sur ${rel} : ${result.aborted}`);
              break;
            }
            const message = describeError(err);
            result.failed.push({ path: rel, message });
            this.host.log.warn(`Échec de l'envoi de ${rel} : ${message}`);
          }
        }
        onProgress({ done: result.uploaded + result.failed.length, total: list.length });
        return result;
      });
    } finally {
      this.workspaceUploadRunning = false;
      this.activeControllers.delete(controller);
    }
  }

  /** Aborts transfers, drops queued uploads and closes the connection. */
  dispose(): void {
    this.disposed = true;
    this.abortAll();
    this.queue.dispose();
    this.closeConnection();
    this.stateListeners.clear();
  }

  // ---------------------------------------------------------------------------

  private async uploadOne(absPath: string, options: UploadOptions): Promise<FileUploadResult> {
    const settings = this.requireSettings();
    const rel = toRelativePosix(this.host.rootPath, absPath);
    if (!rel) {
      return 'outside';
    }
    if (new IgnoreMatcher(settings.ignore).isIgnored(rel)) {
      return 'ignored';
    }
    let stats;
    try {
      stats = await fs.lstat(absPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return 'notAFile';
      }
      throw err;
    }
    if (!stats.isFile()) {
      return 'notAFile';
    }
    const signature = { size: stats.size, mtimeMs: stats.mtimeMs };
    const previous = this.uploadedSignatures.get(rel);
    if (!options.force && previous && previous.size === signature.size && previous.mtimeMs === signature.mtimeMs) {
      return 'unchanged';
    }
    const controller = this.trackController(options.signal);
    try {
      await this.ensureConnected(settings, options.interactive, controller.signal);
      await this.transfer(settings, rel, options.interactive, controller.signal);
    } finally {
      this.activeControllers.delete(controller);
    }
    return 'uploaded';
  }

  /** Uploads one relative path, reconnecting once if the connection was lost. */
  private async transfer(settings: SftpSettings, rel: string, interactive: boolean, signal: AbortSignal): Promise<void> {
    const localPath = path.join(this.host.rootPath, ...rel.split('/'));
    const remotePath = toRemotePath(settings.remotePath, rel);
    const before = await fs.lstat(localPath);
    if (!before.isFile()) {
      throw Object.assign(new Error(`${rel} n'est plus un fichier ordinaire.`), { code: 'ENOENT' });
    }
    for (let attempt = 0; ; attempt++) {
      const conn = await this.ensureConnected(settings, interactive, signal);
      try {
        for (const dir of remoteParentDirs(settings.remotePath, rel)) {
          await this.ensureRemoteDir(conn, dir);
        }
        await conn.upload(localPath, remotePath, signal);
        this.uploadedSignatures.set(rel, { size: before.size, mtimeMs: before.mtimeMs });
        this.host.log.info(`Envoyé : ${rel} → ${remotePath}`);
        return;
      } catch (err) {
        if (signal.aborted) {
          throw new CancelledError();
        }
        if (attempt === 0 && (isConnectionLost(err) || !conn.isOpen)) {
          this.host.log.warn(`Connexion perdue pendant l'envoi de ${rel}, nouvelle tentative…`);
          this.closeConnection();
          continue;
        }
        throw err;
      }
    }
  }

  private async ensureRemoteDir(conn: RemoteConnection, dir: string): Promise<void> {
    if (this.createdDirs.has(dir)) {
      return;
    }
    try {
      const stats = await conn.stat(dir);
      if (!stats.isDirectory()) {
        throw Object.assign(new Error(`Le chemin distant ${dir} existe mais n'est pas un dossier.`), { code: 4 });
      }
    } catch (err) {
      const code = (err as { code?: unknown }).code;
      if (code === 3) {
        // Some servers (chroot, shared hosting) forbid stat on parent folders: assume it exists.
        this.createdDirs.add(dir);
        return;
      }
      if (code !== 2) {
        throw err;
      }
      try {
        await conn.mkdir(dir);
      } catch (mkdirErr) {
        // Another client may have created it in the meantime.
        const stats = await conn.stat(dir).catch(() => undefined);
        if (!stats?.isDirectory()) {
          throw mkdirErr;
        }
      }
    }
    this.createdDirs.add(dir);
  }

  private async ensureConnected(settings: SftpSettings, interactive: boolean, signal?: AbortSignal): Promise<RemoteConnection> {
    if (this.disposed) {
      throw new CancelledError('Extension arrêtée');
    }
    if (this.connection?.isOpen) {
      return this.connection;
    }
    if (this.connecting) {
      return this.connecting;
    }
    this.connecting = this.openConnection(settings, interactive, signal).finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  private async openConnection(settings: SftpSettings, interactive: boolean, signal?: AbortSignal): Promise<RemoteConnection> {
    this.setState('connecting');
    try {
      let privateKey: Buffer | undefined;
      let keyEncrypted = false;
      if (settings.privateKeyPath) {
        try {
          privateKey = await (this.host.readFile ?? fs.readFile)(settings.privateKeyPath);
        } catch {
          throw new SettingsError([`Clé SSH introuvable ou illisible : ${settings.privateKeyPath} (CursorSFTP.privateKeyPath).`]);
        }
        keyEncrypted = isEncryptedKey(privateKey);
      }
      const credentials = await this.host.getCredentials({ password: !privateKey, passphrase: keyEncrypted }, interactive);
      this.host.registerSecrets(credentials);

      const connectFn = this.host.connect ?? ((o: ConnectOptions) => SftpConnection.connect(o));
      const options: ConnectOptions = {
        host: settings.host,
        port: settings.port,
        username: settings.username,
        password: credentials.password,
        privateKey,
        passphrase: credentials.passphrase,
        readyTimeoutMs: settings.connectTimeoutMs,
        checkHostKey: (fp) => this.host.checkHostKey(settings.host, settings.port, fp, settings.hostFingerprint),
        signal,
      };
      this.host.log.info(`Connexion à ${describeTarget(settings)}…`);
      let conn: RemoteConnection;
      try {
        conn = await connectFn(options);
      } catch (err) {
        if (err instanceof UnknownHostKeyError && interactive && !settings.hostFingerprint) {
          const accepted = await this.host.confirmHostKey(err.host, err.port, err.fingerprint);
          if (!accepted) {
            throw new CancelledError('Connexion annulée : empreinte du serveur non approuvée.');
          }
          conn = await connectFn(options);
        } else {
          throw err;
        }
      }
      if (this.disposed) {
        conn.close();
        throw new CancelledError('Extension arrêtée');
      }
      this.connection = conn;
      this.createdDirs.clear();
      conn.onClose(() => {
        if (this.connection === conn) {
          this.connection = undefined;
          this.createdDirs.clear();
          if (!this.disposed && this.currentState === 'connected') {
            this.host.log.info('Connexion fermée.');
            this.setState('disconnected');
          }
        }
      });
      this.lastErrorMessage = undefined;
      this.host.log.info(`Connecté à ${describeTarget(settings)}.`);
      this.setState('connected');
      return conn;
    } catch (err) {
      if (err instanceof CancelledError) {
        this.setState('disconnected');
      } else {
        this.lastErrorMessage = describeError(err);
        this.host.log.error(`Connexion impossible : ${this.lastErrorMessage}`);
        this.setState('error');
      }
      throw err;
    }
  }

  private closeConnection(): void {
    const conn = this.connection;
    this.connection = undefined;
    this.createdDirs.clear();
    conn?.close();
  }

  private abortAll(): void {
    for (const controller of this.activeControllers) {
      controller.abort();
    }
    this.activeControllers.clear();
  }

  private trackController(signal?: AbortSignal): AbortController {
    const controller = new AbortController();
    if (signal) {
      if (signal.aborted) {
        controller.abort();
      } else {
        signal.addEventListener('abort', () => controller.abort(), { once: true });
      }
    }
    this.activeControllers.add(controller);
    return controller;
  }

  private setState(state: ConnectionState): void {
    if (this.currentState === state) {
      return;
    }
    this.currentState = state;
    for (const listener of [...this.stateListeners]) {
      listener(state);
    }
  }

  /** Records an error from an automatic upload so the status bar can show it. */
  reportError(err: unknown): string {
    const message = describeError(err);
    this.lastErrorMessage = message;
    if (!(err instanceof CancelledError)) {
      this.setState(this.connection?.isOpen ? 'connected' : 'error');
    }
    return message;
  }
}

/**
 * Errors after which continuing a workspace upload makes no sense. Only problems tied to
 * one file (local file vanished or unreadable, remote permission or path problem) let the
 * upload go on with the next file.
 */
function isFatal(err: unknown): boolean {
  const code = (err as { code?: unknown })?.code;
  const perFile = code === 'ENOENT' || code === 'EACCES' || code === 'EPERM' || code === 'EISDIR' || code === 2 || code === 3 || code === 4;
  return !perFile || isConnectionLost(err);
}

/** Detects private keys that need a passphrase (OpenSSH and PEM formats). */
export function isEncryptedKey(key: Buffer): boolean {
  const text = key.toString('utf8');
  if (/Proc-Type:\s*4,ENCRYPTED/.test(text) || text.includes('BEGIN ENCRYPTED PRIVATE KEY')) {
    return true;
  }
  const match = /-----BEGIN OPENSSH PRIVATE KEY-----([\s\S]+?)-----END OPENSSH PRIVATE KEY-----/.exec(text);
  if (!match) {
    return false;
  }
  const body = Buffer.from(match[1].replace(/\s+/g, ''), 'base64');
  // Layout: "openssh-key-v1\0", then a length-prefixed cipher name ("none" when not encrypted).
  const magic = 'openssh-key-v1\0';
  if (body.toString('latin1', 0, magic.length) !== magic || body.length < magic.length + 4) {
    return false;
  }
  const len = body.readUInt32BE(magic.length);
  const cipher = body.toString('latin1', magic.length + 4, magic.length + 4 + len);
  return cipher !== 'none';
}
