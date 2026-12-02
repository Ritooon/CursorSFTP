import * as vscode from 'vscode';
import { describeTarget, SftpSettings } from './core/config';
import { CancelledError, describeError, MissingSecretError, SettingsError, UnknownHostKeyError } from './core/errors';
import { FileUploadResult } from './core/session';
import { FolderSession } from './vscode/folderSession';
import { KnownHosts } from './vscode/hostKeys';
import { RedactingLogger } from './vscode/logger';
import { promptSecret, SecretStore } from './vscode/secrets';
import { StatusBar } from './vscode/statusBar';

let controller: Controller | undefined;

export function activate(context: vscode.ExtensionContext): void {
  controller = new Controller(context);
  context.subscriptions.push(controller);
}

export function deactivate(): void {
  // Aborts transfers in progress, drops queued uploads and closes every connection.
  controller?.dispose();
  controller = undefined;
}

class Controller implements vscode.Disposable {
  private readonly logger = new RedactingLogger();
  private readonly secrets: SecretStore;
  private readonly knownHosts: KnownHosts;
  private readonly sessions = new Map<string, FolderSession>();
  private readonly statusBar: StatusBar;
  private readonly disposables: vscode.Disposable[] = [];
  private disposed = false;

  constructor(context: vscode.ExtensionContext) {
    this.secrets = new SecretStore(context.secrets);
    this.knownHosts = new KnownHosts(context.globalState);
    this.statusBar = new StatusBar(() => this.currentSession());

    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      this.addFolder(folder);
    }

    this.disposables.push(
      this.logger,
      this.statusBar,
      vscode.workspace.onDidChangeWorkspaceFolders((e) => {
        e.removed.forEach((f) => this.removeFolder(f));
        e.added.forEach((f) => this.addFolder(f));
        this.statusBar.update();
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        for (const session of this.sessions.values()) {
          if (e.affectsConfiguration('CursorSFTP', session.folder.uri)) {
            session.reload();
          }
        }
      }),
      vscode.workspace.onDidSaveTextDocument((doc) => this.onSaved(doc.uri)),
      vscode.workspace.onDidSaveNotebookDocument((doc) => this.onSaved(doc.uri)),
      vscode.window.onDidChangeActiveTextEditor(() => this.statusBar.update()),
      vscode.commands.registerCommand('CursorSFTP.uploadWorkspace', (f?: vscode.WorkspaceFolder) => this.uploadWorkspace(f)),
      vscode.commands.registerCommand('CursorSFTP.uploadActiveFile', (uri?: vscode.Uri) => this.uploadActiveFile(uri)),
      vscode.commands.registerCommand('CursorSFTP.testConnection', (f?: vscode.WorkspaceFolder) => this.testConnection(f)),
      vscode.commands.registerCommand('CursorSFTP.disconnect', (f?: vscode.WorkspaceFolder) => this.disconnect(f)),
      vscode.commands.registerCommand('CursorSFTP.setPassword', (f?: vscode.WorkspaceFolder) => this.setSecret('password', f)),
      vscode.commands.registerCommand('CursorSFTP.setPassphrase', (f?: vscode.WorkspaceFolder) => this.setSecret('passphrase', f)),
      vscode.commands.registerCommand('CursorSFTP.clearSecrets', (f?: vscode.WorkspaceFolder) => this.clearSecrets(f)),
      vscode.commands.registerCommand('CursorSFTP.forgetHostKey', (f?: vscode.WorkspaceFolder) => this.forgetHostKey(f)),
      vscode.commands.registerCommand('CursorSFTP.openSettings', () =>
        vscode.commands.executeCommand('workbench.action.openWorkspaceSettings', 'CursorSFTP'),
      ),
      vscode.commands.registerCommand('CursorSFTP.showLog', () => this.logger.show()),
      vscode.commands.registerCommand('CursorSFTP.showMenu', (f?: vscode.WorkspaceFolder) => this.showMenu(f)),
    );
    this.statusBar.update();
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    for (const session of this.sessions.values()) {
      session.dispose();
    }
    this.sessions.clear();
    for (const d of this.disposables) {
      d.dispose();
    }
  }

  // --- folders -------------------------------------------------------------------

  private addFolder(folder: vscode.WorkspaceFolder): void {
    if (folder.uri.scheme !== 'file' || this.sessions.has(folder.uri.toString())) {
      return;
    }
    const session = new FolderSession(folder, {
      logger: this.logger,
      secrets: this.secrets,
      knownHosts: this.knownHosts,
      onDidChange: () => this.statusBar.update(),
    });
    this.sessions.set(folder.uri.toString(), session);
  }

  private removeFolder(folder: vscode.WorkspaceFolder): void {
    const key = folder.uri.toString();
    this.sessions.get(key)?.dispose();
    this.sessions.delete(key);
  }

  private sessionFor(uri: vscode.Uri): FolderSession | undefined {
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    return folder ? this.sessions.get(folder.uri.toString()) : undefined;
  }

  /** The folder shown in the status bar: the active editor's, else the first configured one. */
  private currentSession(): FolderSession | undefined {
    const uri = vscode.window.activeTextEditor?.document.uri;
    const fromEditor = uri ? this.sessionFor(uri) : undefined;
    if (fromEditor?.isConfigured) {
      return fromEditor;
    }
    return [...this.sessions.values()].find((s) => s.isConfigured) ?? fromEditor;
  }

  /** Resolves the folder a command applies to, asking when several folders are configured. */
  private async pickSession(folder?: vscode.WorkspaceFolder): Promise<FolderSession | undefined> {
    if (folder && this.sessions.has(folder.uri.toString())) {
      return this.sessions.get(folder.uri.toString());
    }
    const all = [...this.sessions.values()];
    if (all.length === 0) {
      void vscode.window.showWarningMessage('CursorSFTP : ouvrez d\'abord un dossier (workspace) local.');
      return undefined;
    }
    const configured = all.filter((s) => s.isConfigured);
    const candidates = configured.length > 0 ? configured : all;
    if (candidates.length === 1) {
      return candidates[0];
    }
    const current = this.currentSession();
    const picked = await vscode.window.showQuickPick(
      candidates.map((s) => ({
        label: s.folder.name,
        description: s.settings.status === 'valid' ? describeTarget(s.settings.settings) : 'réglages incomplets',
        picked: s === current,
        session: s,
      })),
      { placeHolder: 'Choisissez le dossier du workspace' },
    );
    return picked?.session;
  }

  /** Validated settings of the session, or shows a readable error and returns undefined. */
  private requireSettings(session: FolderSession): SftpSettings | undefined {
    const result = session.settings;
    if (result.status === 'valid') {
      return result.settings;
    }
    const message =
      result.status === 'notConfigured'
        ? `SFTP n'est pas configuré pour « ${session.folder.name} » : renseignez au moins l'hôte, l'utilisateur et le dossier distant.`
        : `Réglages SFTP invalides pour « ${session.folder.name} » : ${result.errors.join(' ')}`;
    void vscode.window.showErrorMessage(message, 'Ouvrir les réglages').then((choice) => {
      if (choice) {
        void vscode.commands.executeCommand('CursorSFTP.openSettings');
      }
    });
    return undefined;
  }

  // --- automatic uploads -----------------------------------------------------------

  private onSaved(uri: vscode.Uri): void {
    if (uri.scheme !== 'file') {
      return;
    }
    this.sessionFor(uri)?.handleSaved(uri);
  }

  // --- commands --------------------------------------------------------------------

  private async uploadWorkspace(folder?: vscode.WorkspaceFolder): Promise<void> {
    const session = await this.pickSession(folder);
    if (!session) {
      return;
    }
    const settings = this.requireSettings(session);
    if (!settings) {
      return;
    }
    if (session.core.isWorkspaceUploadRunning) {
      void vscode.window.showInformationMessage('CursorSFTP : un envoi du workspace est déjà en cours pour ce dossier.');
      return;
    }

    let files: string[];
    let skippedLinks: string[];
    try {
      ({ files, skippedLinks } = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Window, title: 'CursorSFTP : recherche des fichiers…' },
        () => session.core.listWorkspaceFiles(),
      ));
    } catch (err) {
      void vscode.window.showErrorMessage(`CursorSFTP : impossible de lister les fichiers. ${describeError(err)}`);
      return;
    }
    if (files.length === 0) {
      void vscode.window.showInformationMessage('CursorSFTP : aucun fichier à envoyer (tout est ignoré ou le dossier est vide).');
      return;
    }
    if (settings.confirmWorkspaceUpload) {
      const choice = await vscode.window.showWarningMessage(
        `Envoyer ${files.length} fichier(s) de « ${session.folder.name} » vers ${describeTarget(settings)} ?`,
        {
          modal: true,
          detail:
            'Les fichiers distants du même nom seront remplacés. Aucun fichier n\'est supprimé sur le serveur. ' +
            `Chemins ignorés : ${settings.ignore.length > 0 ? settings.ignore.join(', ') : 'aucun'}.`,
        },
        'Envoyer',
      );
      if (choice !== 'Envoyer') {
        return;
      }
    }

    const cancel = new AbortController();
    try {
      const result = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `CursorSFTP : envoi de « ${session.folder.name} »`, cancellable: true },
        async (progress, token) => {
          token.onCancellationRequested(() => cancel.abort());
          let reported = 0;
          const running = session.core.uploadWorkspace(
            files,
            ({ done, total, current }) => {
              const pct = total === 0 ? 100 : (done / total) * 100;
              progress.report({ increment: pct - reported, message: current ? `${done}/${total} — ${current}` : `${done}/${total}` });
              reported = pct;
            },
            cancel.signal,
          );
          this.statusBar.update();
          return running;
        },
      );
      result.skippedLinks.push(...skippedLinks);
      this.statusBar.update();
      if (result.skippedLinks.length > 0) {
        this.logger.info(`Liens symboliques non envoyés : ${result.skippedLinks.join(', ')}`);
      }
      if (result.aborted) {
        void this.showWithLog(
          'error',
          `CursorSFTP : envoi interrompu après ${result.uploaded}/${result.total} fichier(s). ${result.aborted}`,
        );
      } else if (result.cancelled) {
        void vscode.window.showWarningMessage(`CursorSFTP : envoi annulé après ${result.uploaded}/${result.total} fichier(s).`);
      } else if (result.failed.length > 0) {
        void this.showWithLog(
          'warning',
          `CursorSFTP : ${result.uploaded} fichier(s) envoyé(s), ${result.failed.length} en échec (premier : ${result.failed[0].path} — ${result.failed[0].message}).`,
        );
      } else {
        void vscode.window.showInformationMessage(`CursorSFTP : ${result.uploaded} fichier(s) envoyé(s) vers ${describeTarget(settings)}.`);
      }
    } catch (err) {
      this.statusBar.update();
      this.showCommandError('Envoi du workspace impossible', err, session);
    }
  }

  private async uploadActiveFile(uri?: vscode.Uri): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    const target = uri instanceof vscode.Uri ? uri : editor?.document.uri;
    if (!target || target.scheme !== 'file') {
      void vscode.window.showWarningMessage('CursorSFTP : aucun fichier local actif à envoyer.');
      return;
    }
    const session = this.sessionFor(target);
    if (!session) {
      void vscode.window.showWarningMessage('CursorSFTP : ce fichier n\'appartient à aucun dossier du workspace.');
      return;
    }
    const settings = this.requireSettings(session);
    if (!settings) {
      return;
    }
    const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === target.toString());
    if (doc?.isDirty) {
      void vscode.window.showWarningMessage('CursorSFTP : le fichier a des modifications non enregistrées ; c\'est la version enregistrée sur le disque qui est envoyée.');
    }
    try {
      const result: FileUploadResult = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Window, title: 'CursorSFTP : envoi…' },
        () => session.core.uploadFile(target.fsPath, { interactive: true, force: true }),
      );
      const messages: Partial<Record<FileUploadResult, string>> = {
        uploaded: `CursorSFTP : ${vscode.workspace.asRelativePath(target, false)} envoyé.`,
        ignored: 'CursorSFTP : ce fichier correspond à un chemin ignoré (CursorSFTP.ignore), il n\'est pas envoyé.',
        notAFile: 'CursorSFTP : ce chemin n\'est pas un fichier ordinaire (supprimé, dossier ou lien symbolique).',
        outside: 'CursorSFTP : ce fichier est hors du dossier du workspace.',
      };
      const message = messages[result];
      if (message) {
        void (result === 'uploaded' ? vscode.window.setStatusBarMessage(`$(check) ${message}`, 4000) : vscode.window.showWarningMessage(message));
      }
    } catch (err) {
      this.showCommandError('Envoi impossible', err, session);
    }
  }

  private async testConnection(folder?: vscode.WorkspaceFolder): Promise<void> {
    const session = await this.pickSession(folder);
    if (!session || !this.requireSettings(session)) {
      return;
    }
    try {
      const result = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `CursorSFTP : test de la connexion (${session.folder.name})…` },
        () => session.core.testConnection(),
      );
      if (result.remoteRootExists) {
        void vscode.window.showInformationMessage(`CursorSFTP : connexion réussie à ${result.target}.`);
      } else {
        void vscode.window.showWarningMessage(
          `CursorSFTP : connexion réussie, mais le dossier distant n'existe pas encore (${result.target}). Il sera créé au premier envoi si les droits le permettent.`,
        );
      }
    } catch (err) {
      this.showCommandError('Test de connexion échoué', err, session);
    }
  }

  private async disconnect(folder?: vscode.WorkspaceFolder): Promise<void> {
    const session = await this.pickSession(folder);
    if (session) {
      await session.core.disconnect();
      void vscode.window.setStatusBarMessage('CursorSFTP : déconnecté', 3000);
    }
  }

  private async setSecret(kind: 'password' | 'passphrase', folder?: vscode.WorkspaceFolder): Promise<void> {
    const session = await this.pickSession(folder);
    if (!session) {
      return;
    }
    const settings = this.requireSettings(session);
    if (!settings) {
      return;
    }
    if (kind === 'passphrase' && !settings.privateKeyPath) {
      void vscode.window.showWarningMessage('CursorSFTP : la passphrase ne sert qu\'avec une clé SSH. Renseignez d\'abord CursorSFTP.privateKeyPath.');
      return;
    }
    const value = await promptSecret(kind, describeTarget(settings));
    if (value === undefined) {
      return;
    }
    await this.secrets.store(kind, session.folder.uri, settings, value);
    this.logger.addSecret(value);
    session.resetConnection();
    void vscode.window.showInformationMessage(kind === 'password' ? 'CursorSFTP : mot de passe enregistré.' : 'CursorSFTP : passphrase enregistrée.');
  }

  private async clearSecrets(folder?: vscode.WorkspaceFolder): Promise<void> {
    const session = await this.pickSession(folder);
    if (!session) {
      return;
    }
    const settings = this.requireSettings(session);
    if (!settings) {
      return;
    }
    await this.secrets.delete('password', session.folder.uri, settings);
    await this.secrets.delete('passphrase', session.folder.uri, settings);
    session.resetConnection();
    void vscode.window.showInformationMessage(`CursorSFTP : mot de passe et passphrase effacés pour ${describeTarget(settings)}.`);
  }

  private async forgetHostKey(folder?: vscode.WorkspaceFolder): Promise<void> {
    const session = await this.pickSession(folder);
    if (!session) {
      return;
    }
    const settings = this.requireSettings(session);
    if (!settings) {
      return;
    }
    const removed = await this.knownHosts.forget(settings.host, settings.port);
    session.resetConnection();
    void vscode.window.showInformationMessage(
      removed
        ? `CursorSFTP : empreinte de ${settings.host}:${settings.port} oubliée. Elle sera redemandée à la prochaine connexion.`
        : `CursorSFTP : aucune empreinte mémorisée pour ${settings.host}:${settings.port}.`,
    );
  }

  private async showMenu(folder?: vscode.WorkspaceFolder): Promise<void> {
    const session = await this.pickSession(folder);
    if (!session) {
      return;
    }
    const f = session.folder;
    const items: (vscode.QuickPickItem & { command: string; args: unknown[] })[] = [
      { label: '$(plug) Tester la connexion', command: 'CursorSFTP.testConnection', args: [f] },
      { label: '$(cloud-upload) Envoyer tout le workspace', command: 'CursorSFTP.uploadWorkspace', args: [f] },
    ];
    if (vscode.window.activeTextEditor?.document.uri.scheme === 'file') {
      items.push({ label: '$(file) Envoyer le fichier actif', command: 'CursorSFTP.uploadActiveFile', args: [] });
    }
    if (session.core.state === 'connected') {
      items.push({ label: '$(debug-disconnect) Se déconnecter', command: 'CursorSFTP.disconnect', args: [f] });
    }
    items.push(
      { label: '$(key) Définir le mot de passe', command: 'CursorSFTP.setPassword', args: [f] },
      { label: '$(key) Définir la passphrase de la clé SSH', command: 'CursorSFTP.setPassphrase', args: [f] },
      { label: '$(settings-gear) Ouvrir les réglages', command: 'CursorSFTP.openSettings', args: [] },
      { label: '$(output) Afficher le journal', command: 'CursorSFTP.showLog', args: [] },
    );
    const picked = await vscode.window.showQuickPick(items, { placeHolder: `CursorSFTP — ${f.name} (${session.core.state})` });
    if (picked) {
      await vscode.commands.executeCommand(picked.command, ...picked.args);
    }
  }

  // --- messages ------------------------------------------------------------------

  private showCommandError(prefix: string, err: unknown, session: FolderSession): void {
    if (err instanceof CancelledError) {
      void vscode.window.setStatusBarMessage(`CursorSFTP : ${err.message}`, 4000);
      return;
    }
    const message = describeError(err);
    this.logger.error(`${prefix} (${session.folder.name}) : ${message}`);
    const actions: string[] = [];
    const authFailed = (err as { level?: unknown })?.level === 'client-authentication';
    if ((err instanceof MissingSecretError && err.secret === 'password') || authFailed) {
      actions.push('Définir le mot de passe');
    }
    if (err instanceof MissingSecretError && err.secret === 'passphrase') {
      actions.push('Définir la passphrase');
    }
    if (err instanceof SettingsError) {
      actions.push('Ouvrir les réglages');
    }
    if (err instanceof UnknownHostKeyError) {
      actions.push('Tester la connexion');
    }
    actions.push('Afficher le journal');
    void vscode.window.showErrorMessage(`CursorSFTP : ${prefix.toLowerCase()}. ${message}`, ...actions).then((choice) => {
      const commands: Record<string, string> = {
        'Définir le mot de passe': 'CursorSFTP.setPassword',
        'Définir la passphrase': 'CursorSFTP.setPassphrase',
        'Ouvrir les réglages': 'CursorSFTP.openSettings',
        'Tester la connexion': 'CursorSFTP.testConnection',
        'Afficher le journal': 'CursorSFTP.showLog',
      };
      if (choice) {
        void vscode.commands.executeCommand(commands[choice], session.folder);
      }
    });
  }

  private async showWithLog(kind: 'error' | 'warning', message: string): Promise<void> {
    const show = kind === 'error' ? vscode.window.showErrorMessage : vscode.window.showWarningMessage;
    const choice = await show(message, 'Afficher le journal');
    if (choice) {
      this.logger.show();
    }
  }
}
