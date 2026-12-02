import * as vscode from 'vscode';
import { HostKeyStatus } from '../core/sftpConnection';

const STATE_KEY = 'CursorSFTP.knownHosts';

/** Trust-on-first-use store of server fingerprints, like ~/.ssh/known_hosts. */
export class KnownHosts {
  constructor(private readonly state: vscode.Memento) {}

  check(host: string, port: number, fingerprint: string, expected: string | undefined): HostKeyStatus {
    const reference = expected ?? this.all()[KnownHosts.id(host, port)];
    if (!reference) {
      return { status: 'unknown' };
    }
    return reference === fingerprint ? { status: 'trusted' } : { status: 'mismatch', expected: reference };
  }

  async confirm(host: string, port: number, fingerprint: string): Promise<boolean> {
    const choice = await vscode.window.showWarningMessage(
      `Première connexion à ${host}:${port}. Faire confiance à ce serveur ?`,
      {
        modal: true,
        detail:
          `Empreinte de la clé du serveur :\n${fingerprint}\n\n` +
          'Comparez-la avec celle donnée par votre hébergeur (ou « ssh-keygen -lf » sur le serveur). Elle sera mémorisée ; ' +
          'une empreinte différente lors d\'une prochaine connexion sera refusée.',
      },
      'Faire confiance',
    );
    if (choice !== 'Faire confiance') {
      return false;
    }
    await this.state.update(STATE_KEY, { ...this.all(), [KnownHosts.id(host, port)]: fingerprint });
    return true;
  }

  async forget(host: string, port: number): Promise<boolean> {
    const all = { ...this.all() };
    const id = KnownHosts.id(host, port);
    if (!(id in all)) {
      return false;
    }
    delete all[id];
    await this.state.update(STATE_KEY, all);
    return true;
  }

  private all(): Record<string, string> {
    return this.state.get<Record<string, string>>(STATE_KEY) ?? {};
  }

  private static id(host: string, port: number): string {
    return `${host.toLowerCase()}:${port}`;
  }
}
