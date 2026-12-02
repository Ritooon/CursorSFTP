import * as vscode from 'vscode';
import { SftpSettings } from '../core/config';

export type SecretKind = 'password' | 'passphrase';

/**
 * Stores the password and the key passphrase in VS Code's SecretStorage (OS keychain).
 * Keys are bound to the workspace folder AND to the target, so a password saved for
 * one server is never sent to another one after the settings change.
 */
export class SecretStore {
  constructor(private readonly storage: vscode.SecretStorage) {}

  static keyFor(kind: SecretKind, folder: vscode.Uri, settings: Pick<SftpSettings, 'host' | 'port' | 'username' | 'privateKeyPath'>): string {
    const target =
      kind === 'password'
        ? `${settings.username}@${settings.host}:${settings.port}`
        : `${settings.privateKeyPath ?? ''}`;
    return `CursorSFTP/${kind}/${folder.toString()}/${target}`;
  }

  get(kind: SecretKind, folder: vscode.Uri, settings: SftpSettings): Thenable<string | undefined> {
    return this.storage.get(SecretStore.keyFor(kind, folder, settings));
  }

  store(kind: SecretKind, folder: vscode.Uri, settings: SftpSettings, value: string): Thenable<void> {
    return this.storage.store(SecretStore.keyFor(kind, folder, settings), value);
  }

  delete(kind: SecretKind, folder: vscode.Uri, settings: SftpSettings): Thenable<void> {
    return this.storage.delete(SecretStore.keyFor(kind, folder, settings));
  }
}

/** Asks for a secret in a masked input box. Returns undefined if the user cancels. */
export function promptSecret(kind: SecretKind, target: string): Thenable<string | undefined> {
  return vscode.window.showInputBox({
    title: kind === 'password' ? `Mot de passe SFTP pour ${target}` : 'Passphrase de la clé SSH',
    prompt: 'Il sera enregistré de façon sécurisée (trousseau du système) et jamais affiché.',
    password: true,
    ignoreFocusOut: true,
    validateInput: (value) => (value.length === 0 ? 'La valeur ne peut pas être vide.' : undefined),
  });
}
