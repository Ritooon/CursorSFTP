import * as vscode from 'vscode';
import { describeTarget } from '../core/config';
import { ConnectionState } from '../core/session';
import { FolderSession } from './folderSession';

const LABELS: Record<ConnectionState, { icon: string; text: string }> = {
  disconnected: { icon: '$(debug-disconnect)', text: 'déconnecté' },
  connecting: { icon: '$(sync~spin)', text: 'connexion…' },
  connected: { icon: '$(vm-connect)', text: 'connecté' },
  error: { icon: '$(error)', text: 'erreur' },
};

/**
 * Two status bar items: the connection state of the current folder (click: SFTP menu)
 * and an "upload workspace" button. Hidden when no folder has SFTP settings.
 */
export class StatusBar implements vscode.Disposable {
  private readonly stateItem: vscode.StatusBarItem;
  private readonly uploadItem: vscode.StatusBarItem;

  constructor(private readonly current: () => FolderSession | undefined) {
    this.stateItem = vscode.window.createStatusBarItem('CursorSFTP.state', vscode.StatusBarAlignment.Left, 50);
    this.stateItem.name = 'CursorSFTP : état de la connexion';
    this.uploadItem = vscode.window.createStatusBarItem('CursorSFTP.upload', vscode.StatusBarAlignment.Left, 49);
    this.uploadItem.name = 'CursorSFTP : envoyer le workspace';
  }

  update(): void {
    const session = this.current();
    if (!session || !session.isConfigured) {
      this.stateItem.hide();
      this.uploadItem.hide();
      return;
    }
    const settings = session.settings;
    const state: ConnectionState = settings.status === 'invalid' ? 'error' : session.core.state;
    const label = LABELS[state];
    const tooltip = new vscode.MarkdownString(undefined, true);
    tooltip.isTrusted = false;

    tooltip.appendMarkdown(`**CursorSFTP — ${escape(session.folder.name)}** : ${label.text}\n\n`);
    if (settings.status === 'valid') {
      tooltip.appendMarkdown(`Cible : ${code(describeTarget(settings.settings))}\n\n`);
      tooltip.appendMarkdown(`Mode d'envoi : ${code(settings.settings.uploadMode)}\n\n`);
    } else if (settings.status === 'invalid') {
      tooltip.appendMarkdown(`Réglages invalides :\n\n${settings.errors.map((e) => `- ${escape(e)}`).join('\n')}\n\n`);
    }
    if (session.core.lastError && settings.status === 'valid') {
      tooltip.appendMarkdown(`$(warning) Dernière erreur : ${escape(session.core.lastError)}\n\n`);
    }
    tooltip.appendMarkdown('Cliquez pour tester la connexion ou ouvrir le menu SFTP.');

    this.stateItem.text = `${label.icon} SFTP : ${label.text}`;
    this.stateItem.tooltip = tooltip;
    this.stateItem.backgroundColor = state === 'error' ? new vscode.ThemeColor('statusBarItem.errorBackground') : undefined;
    this.stateItem.command = { command: 'CursorSFTP.showMenu', title: 'Menu SFTP', arguments: [session.folder] };
    this.stateItem.show();

    const busy = session.core.isWorkspaceUploadRunning;
    this.uploadItem.text = busy ? '$(sync~spin) Envoi…' : '$(cloud-upload) Envoyer';
    this.uploadItem.tooltip = busy ? 'Envoi du workspace en cours' : `Envoyer tout le dossier « ${session.folder.name} » vers le serveur SFTP`;
    this.uploadItem.command = { command: 'CursorSFTP.uploadWorkspace', title: 'Envoyer tout le workspace', arguments: [session.folder] };
    this.uploadItem.show();
  }

  dispose(): void {
    this.stateItem.dispose();
    this.uploadItem.dispose();
  }
}

function escape(text: string): string {
  return text.replace(/[\\`*_{}[\]()#+\-.!|<>]/g, '\\$&');
}

function code(text: string): string {
  return '`' + text.replace(/`/g, "'") + '`';
}
