import * as os from 'os';
import * as vscode from 'vscode';
import { describeTarget, RawSettings, SftpSettings, validateSettings, ValidationResult } from '../core/config';
import { CancelledError, describeError, MissingSecretError, UnknownHostKeyError } from '../core/errors';
import { Credentials, SftpSession } from '../core/session';
import { KnownHosts } from './hostKeys';
import { RedactingLogger } from './logger';
import { promptSecret, SecretStore } from './secrets';

/** Delay used to group file-system events in "always" mode. */
const ALWAYS_DEBOUNCE_MS = 750;

export interface FolderSessionDeps {
  logger: RedactingLogger;
  secrets: SecretStore;
  knownHosts: KnownHosts;
  onDidChange: () => void;
}

export function readRawSettings(folder: vscode.WorkspaceFolder): RawSettings {
  const c = vscode.workspace.getConfiguration('CursorSFTP', folder.uri);
  return {
    host: c.get('host'),
    port: c.get('port'),
    username: c.get('username'),
    remotePath: c.get('remotePath'),
    uploadMode: c.get('uploadMode'),
    ignore: c.get('ignore'),
    privateKeyPath: c.get('privateKeyPath'),
    hostFingerprint: c.get('hostFingerprint'),
    connectTimeout: c.get('connectTimeout'),
    alwaysMaxBatchSize: c.get('always.maxBatchSize'),
    confirmWorkspaceUpload: c.get('confirmWorkspaceUpload'),
  };
}

/** Glue between one workspace folder and its `SftpSession`. */
export class FolderSession implements vscode.Disposable {
  readonly core: SftpSession;
  private settingsResult: ValidationResult;
  private watcher: vscode.FileSystemWatcher | undefined;
  private watcherSubscriptions: vscode.Disposable[] = [];
  private batch = new Set<string>();
  private batchTimer: NodeJS.Timeout | undefined;
  private lastNotifiedError: string | undefined;
  private invalidSettingsNotified = false;
  private disposed = false;

  constructor(readonly folder: vscode.WorkspaceFolder, private readonly deps: FolderSessionDeps) {
    this.settingsResult = this.computeSettings();
    this.core = new SftpSession({
      rootPath: folder.uri.fsPath,
      getSettings: () => this.settingsResult,
      getCredentials: (need, interactive) => this.getCredentials(need, interactive),
      checkHostKey: (host, port, fp, expected) => deps.knownHosts.check(host, port, fp, expected),
      confirmHostKey: (host, port, fp) => deps.knownHosts.confirm(host, port, fp),
      registerSecrets: (secrets: Credentials) => {
        deps.logger.addSecret(secrets.password);
        deps.logger.addSecret(secrets.passphrase);
      },
      log: deps.logger,
    });
    this.core.onStateChange(() => deps.onDidChange());
    this.updateWatcher();
  }

  get settings(): ValidationResult {
    return this.settingsResult;
  }

  get isConfigured(): boolean {
    return this.settingsResult.status !== 'notConfigured';
  }

  /** Called when `CursorSFTP.*` changes for this folder. */
  reload(): void {
    this.settingsResult = this.computeSettings();
    this.invalidSettingsNotified = false;
    this.lastNotifiedError = undefined;
    this.core.resetAfterSettingsChange();
    this.updateWatcher();
    this.deps.onDidChange();
  }

  /** Forgets the open connection so the next transfer uses new credentials. */
  resetConnection(): void {
    this.core.resetAfterSettingsChange();
    this.deps.onDidChange();
  }

  /** A document of this folder was saved in the editor. */
  handleSaved(uri: vscode.Uri): void {
    const result = this.settingsResult;
    if (result.status === 'notConfigured') {
      return;
    }
    if (result.status === 'invalid') {
      if (result.uploadMode !== 'never') {
        this.notifyInvalidSettings(result.errors);
      }
      return;
    }
    if (result.settings.uploadMode === 'never') {
      return;
    }
    this.enqueue(uri.fsPath);
  }

  /** Secrets for this folder's target, from SecretStorage or (interactive only) from the user. */
  private async getCredentials(need: { password: boolean; passphrase: boolean }, interactive: boolean): Promise<Credentials> {
    const settings = this.core.requireSettings();
    const credentials: Credentials = {};
    if (need.password) {
      credentials.password = await this.getSecret('password', settings, interactive);
    }
    if (need.passphrase) {
      credentials.passphrase = await this.getSecret('passphrase', settings, interactive);
    }
    return credentials;
  }

  private async getSecret(kind: 'password' | 'passphrase', settings: SftpSettings, interactive: boolean): Promise<string> {
    const stored = await this.deps.secrets.get(kind, this.folder.uri, settings);
    if (stored) {
      return stored;
    }
    if (!interactive) {
      throw new MissingSecretError(kind);
    }
    const value = await promptSecret(kind, describeTarget(settings));
    if (value === undefined) {
      throw new CancelledError(kind === 'password' ? 'Mot de passe non saisi.' : 'Passphrase non saisie.');
    }
    await this.deps.secrets.store(kind, this.folder.uri, settings, value);
    return value;
  }

  private enqueue(fsPath: string): void {
    this.core.enqueueFile(
      fsPath,
      (result, rel) => {
        if (result === 'uploaded') {
          this.lastNotifiedError = undefined;
          vscode.window.setStatusBarMessage(`$(check) SFTP : ${rel} envoyé`, 3000);
          this.deps.onDidChange();
        }
      },
      (err, rel) => this.reportAutoUploadError(err, rel),
    );
  }

  /** Shows an automatic-upload error once, not on every save. */
  private reportAutoUploadError(err: unknown, rel: string): void {
    if (this.disposed || err instanceof CancelledError) {
      return;
    }
    const message = this.core.reportError(err);
    this.deps.logger.error(`Échec de l'envoi automatique de ${rel} : ${message}`);
    this.deps.onDidChange();
    if (message === this.lastNotifiedError) {
      return;
    }
    this.lastNotifiedError = message;
    const actions: string[] = [];
    if (err instanceof MissingSecretError) {
      actions.push(err.secret === 'password' ? 'Définir le mot de passe' : 'Définir la passphrase');
    } else if (err instanceof UnknownHostKeyError) {
      actions.push('Tester la connexion');
    }
    actions.push('Afficher le journal');
    void vscode.window.showErrorMessage(`CursorSFTP (${this.folder.name}) : échec de l'envoi de ${rel}. ${message}`, ...actions).then((choice) => {
      switch (choice) {
        case 'Définir le mot de passe':
          void vscode.commands.executeCommand('CursorSFTP.setPassword', this.folder);
          break;
        case 'Définir la passphrase':
          void vscode.commands.executeCommand('CursorSFTP.setPassphrase', this.folder);
          break;
        case 'Tester la connexion':
          void vscode.commands.executeCommand('CursorSFTP.testConnection', this.folder);
          break;
        case 'Afficher le journal':
          this.deps.logger.show();
          break;
      }
    });
  }

  private notifyInvalidSettings(errors: string[]): void {
    if (this.invalidSettingsNotified) {
      return;
    }
    this.invalidSettingsNotified = true;
    void vscode.window
      .showWarningMessage(`CursorSFTP (${this.folder.name}) : réglages incomplets, aucun envoi automatique. ${errors.join(' ')}`, 'Ouvrir les réglages')
      .then((choice) => {
        if (choice) {
          void vscode.commands.executeCommand('CursorSFTP.openSettings');
        }
      });
  }

  // --- "always" mode -----------------------------------------------------------

  private updateWatcher(): void {
    const wanted = this.settingsResult.status === 'valid' && this.settingsResult.settings.uploadMode === 'always';
    if (wanted && !this.watcher) {
      this.watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(this.folder, '**/*'), false, false, true);
      this.watcherSubscriptions = [
        this.watcher.onDidCreate((uri) => this.addToBatch(uri)),
        this.watcher.onDidChange((uri) => this.addToBatch(uri)),
      ];
    } else if (!wanted && this.watcher) {
      this.disposeWatcher();
    }
  }

  private addToBatch(uri: vscode.Uri): void {
    if (uri.scheme !== 'file' || this.settingsResult.status !== 'valid') {
      return;
    }
    if (!this.core.isUploadable(uri.fsPath, this.settingsResult.settings)) {
      return;
    }
    this.batch.add(uri.fsPath);
    if (this.batchTimer) {
      clearTimeout(this.batchTimer);
    }
    this.batchTimer = setTimeout(() => void this.flushBatch(), ALWAYS_DEBOUNCE_MS);
  }

  private async flushBatch(): Promise<void> {
    this.batchTimer = undefined;
    const files = [...this.batch];
    this.batch.clear();
    if (this.disposed || files.length === 0 || this.settingsResult.status !== 'valid') {
      return;
    }
    const max = this.settingsResult.settings.alwaysMaxBatchSize;
    if (files.length > max) {
      this.deps.logger.warn(`Mode always : ${files.length} fichiers modifiés d'un coup (limite ${max}), confirmation demandée.`);
      const choice = await vscode.window.showWarningMessage(
        `CursorSFTP (${this.folder.name}) : ${files.length} fichiers ont été modifiés sur le disque. Les envoyer ?`,
        'Envoyer',
        'Ignorer',
      );
      if (choice !== 'Envoyer' || this.disposed) {
        this.deps.logger.info(`Mode always : ${files.length} fichiers non envoyés (choix de l'utilisateur).`);
        return;
      }
    }
    for (const file of files) {
      this.enqueue(file);
    }
  }

  private disposeWatcher(): void {
    if (this.batchTimer) {
      clearTimeout(this.batchTimer);
      this.batchTimer = undefined;
    }
    this.batch.clear();
    for (const s of this.watcherSubscriptions) {
      s.dispose();
    }
    this.watcherSubscriptions = [];
    this.watcher?.dispose();
    this.watcher = undefined;
  }

  private computeSettings(): ValidationResult {
    return validateSettings(readRawSettings(this.folder), { homeDir: os.homedir(), workspaceFolder: this.folder.uri.fsPath });
  }

  describeError(err: unknown): string {
    return describeError(err);
  }

  dispose(): void {
    this.disposed = true;
    this.disposeWatcher();
    this.core.dispose();
  }
}
