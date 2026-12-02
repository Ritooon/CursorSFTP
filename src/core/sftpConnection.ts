import { createHash } from 'crypto';
import { createReadStream } from 'fs';
import { Client, ConnectConfig, SFTPWrapper, Stats } from 'ssh2';
import { CancelledError, HostKeyMismatchError, UnknownHostKeyError } from './errors';

/** OpenSSH-style SHA256 fingerprint of a raw host key (same output as `ssh-keygen -lf`). */
export function fingerprintOf(key: Buffer): string {
  return 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '');
}

export type HostKeyStatus = { status: 'trusted' } | { status: 'unknown' } | { status: 'mismatch'; expected: string };

export interface ConnectOptions {
  host: string;
  port: number;
  username: string;
  password?: string;
  privateKey?: Buffer;
  passphrase?: string;
  readyTimeoutMs: number;
  /** Decides, synchronously, whether a host key fingerprint is accepted. */
  checkHostKey: (fingerprint: string) => HostKeyStatus;
  signal?: AbortSignal;
}

/** Minimal surface used by the session, so tests can replace the real connection. */
export interface RemoteConnection {
  readonly isOpen: boolean;
  onClose(listener: (hadError: boolean) => void): void;
  realpath(remotePath: string): Promise<string>;
  stat(remotePath: string): Promise<Stats>;
  mkdir(remotePath: string): Promise<void>;
  upload(localPath: string, remotePath: string, signal?: AbortSignal): Promise<void>;
  close(): void;
}

/** One SSH connection with its SFTP channel, wrapped in promises. Built on the pure-JavaScript `ssh2` library. */
export class SftpConnection implements RemoteConnection {
  private open = true;
  private readonly closeListeners: ((hadError: boolean) => void)[] = [];
  /** Transfers in progress, failed at once if the connection drops (ssh2 would otherwise leave them pending). */
  private readonly inFlight = new Set<(err: Error) => void>();
  private lastError: Error | undefined;

  private constructor(private readonly client: Client, private readonly sftp: SFTPWrapper) {
    client.on('error', (err) => {
      this.lastError = err;
    });
    client.on('close', () => this.markClosed());
    sftp.on('close', () => this.markClosed());
  }

  get isOpen(): boolean {
    return this.open;
  }

  static connect(options: ConnectOptions): Promise<SftpConnection> {
    return new Promise<SftpConnection>((resolve, reject) => {
      if (options.signal?.aborted) {
        reject(new CancelledError());
        return;
      }
      const client = new Client();
      let settled = false;
      let hostKeyError: Error | undefined;

      const fail = (err: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        options.signal?.removeEventListener('abort', onAbort);
        client.removeAllListeners('ready');
        client.on('error', () => undefined);
        client.end();
        reject(hostKeyError ?? err);
      };
      const onAbort = () => fail(new CancelledError());
      options.signal?.addEventListener('abort', onAbort);

      client.on('keyboard-interactive', (_name, _instructions, _lang, prompts, finish) => {
        // Servers that only allow "keyboard-interactive" usually ask for the password once.
        finish(prompts.map(() => options.password ?? ''));
      });

      client.once('ready', () => {
        client.sftp((err, sftp) => {
          if (err) {
            fail(err);
            return;
          }
          if (settled) {
            sftp.end();
            return;
          }
          settled = true;
          options.signal?.removeEventListener('abort', onAbort);
          client.removeAllListeners('error');
          resolve(new SftpConnection(client, sftp));
        });
      });
      client.on('error', fail);
      client.on('close', () => fail(new Error('Connexion fermée par le serveur pendant l\'ouverture.')));

      const config: ConnectConfig = {
        host: options.host,
        port: options.port,
        username: options.username,
        readyTimeout: options.readyTimeoutMs,
        keepaliveInterval: 15_000,
        keepaliveCountMax: 3,
        tryKeyboard: options.password !== undefined,
        hostVerifier: (key: Buffer) => {
          const fingerprint = fingerprintOf(key);
          const verdict = options.checkHostKey(fingerprint);
          if (verdict.status === 'trusted') {
            return true;
          }
          hostKeyError =
            verdict.status === 'unknown'
              ? new UnknownHostKeyError(options.host, options.port, fingerprint)
              : new HostKeyMismatchError(options.host, options.port, verdict.expected, fingerprint);
          return false;
        },
      };
      if (options.password !== undefined) {
        config.password = options.password;
      }
      if (options.privateKey) {
        config.privateKey = options.privateKey;
        if (options.passphrase !== undefined) {
          config.passphrase = options.passphrase;
        }
      }
      try {
        client.connect(config);
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  onClose(listener: (hadError: boolean) => void): void {
    if (!this.open) {
      listener(this.lastError !== undefined);
      return;
    }
    this.closeListeners.push(listener);
  }

  realpath(remotePath: string): Promise<string> {
    return new Promise((resolve, reject) => this.sftp.realpath(remotePath, (err, abs) => (err ? reject(err) : resolve(abs))));
  }

  stat(remotePath: string): Promise<Stats> {
    return new Promise((resolve, reject) => this.sftp.stat(remotePath, (err, stats) => (err ? reject(err) : resolve(stats))));
  }

  mkdir(remotePath: string): Promise<void> {
    return new Promise((resolve, reject) => this.sftp.mkdir(remotePath, (err) => (err ? reject(err) : resolve())));
  }

  upload(localPath: string, remotePath: string, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new CancelledError());
        return;
      }
      const input = createReadStream(localPath);
      const output = this.sftp.createWriteStream(remotePath, { flags: 'w' });
      let done = false;
      const finish = (err?: Error) => {
        if (done) {
          return;
        }
        done = true;
        this.inFlight.delete(finish);
        signal?.removeEventListener('abort', onAbort);
        if (err) {
          input.destroy();
          output.destroy();
          reject(err);
        } else {
          resolve();
        }
      };
      const onAbort = () => finish(new CancelledError());
      signal?.addEventListener('abort', onAbort);
      if (!this.open) {
        finish(connectionLost());
        return;
      }
      this.inFlight.add(finish);
      input.on('error', finish);
      output.on('error', finish);
      // The SFTP write stream emits 'close' once the remote handle is closed, i.e. the file is complete.
      output.on('close', () => finish());
      input.pipe(output);
    });
  }

  close(): void {
    if (!this.open) {
      return;
    }
    try {
      this.sftp.end();
    } catch {
      // already closed
    }
    this.client.end();
    this.markClosed();
  }

  private markClosed(): void {
    if (!this.open) {
      return;
    }
    this.open = false;
    for (const fail of [...this.inFlight]) {
      fail(connectionLost());
    }
    const hadError = this.lastError !== undefined;
    for (const listener of this.closeListeners.splice(0)) {
      listener(hadError);
    }
  }
}

function connectionLost(): Error {
  return Object.assign(new Error('Connection lost'), { code: 'ECONNRESET' });
}
