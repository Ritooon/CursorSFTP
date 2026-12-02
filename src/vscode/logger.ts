import * as vscode from 'vscode';
import { Logger } from '../core/session';
import { redact } from '../core/redact';

/**
 * Writes to the "CursorSFTP" output channel. Every message goes through `redact`,
 * so a password or passphrase that slipped into an error message is masked.
 */
export class RedactingLogger implements Logger, vscode.Disposable {
  private readonly channel: vscode.LogOutputChannel;
  private readonly secrets = new Set<string>();

  constructor() {
    this.channel = vscode.window.createOutputChannel('CursorSFTP', { log: true });
  }

  addSecret(value: string | undefined): void {
    if (value) {
      this.secrets.add(value);
    }
  }

  info(message: string): void {
    this.channel.info(this.clean(message));
  }

  warn(message: string): void {
    this.channel.warn(this.clean(message));
  }

  error(message: string): void {
    this.channel.error(this.clean(message));
  }

  show(): void {
    this.channel.show(true);
  }

  dispose(): void {
    this.channel.dispose();
  }

  private clean(message: string): string {
    return redact(message, [...this.secrets]);
  }
}
