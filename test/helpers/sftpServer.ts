import * as fs from 'fs';
import * as path from 'path';
import { AddressInfo } from 'net';
import { Server, utils, Connection, SFTPWrapper } from 'ssh2';

const { STATUS_CODE } = utils.sftp;

export interface TestServerOptions {
  root: string;
  username: string;
  password?: string;
  /** Public key (OpenSSH format) accepted for publickey authentication. */
  authorizedKey?: string;
  /** Remote paths starting with this prefix refuse writes with PERMISSION_DENIED. */
  readOnlyPrefix?: string;
  /** Delay added to every WRITE request, to make transfers slow enough to cancel. */
  writeDelayMs?: number;
}

/**
 * Generates a key pair that ssh2 can read back. ssh2's own generator very occasionally
 * produces an ed25519 key its parser rejects, which would make the tests flaky.
 */
export function generateKeyPair(options?: { passphrase: string; cipher: string; rounds: number }): { private: string; public: string } {
  for (let attempt = 0; attempt < 10; attempt++) {
    const pair = options ? utils.generateKeyPairSync('ed25519', options) : utils.generateKeyPairSync('ed25519');
    const parsed = utils.parseKey(pair.private, options?.passphrase);
    if (!(parsed instanceof Error)) {
      return pair;
    }
  }
  throw new Error('Impossible de générer une clé de test lisible');
}

/** In-process SFTP server backed by a local folder, for integration tests. */
export class TestSftpServer {
  readonly hostKey = generateKeyPair();
  private readonly server: Server;
  private readonly clients = new Set<Connection>();
  connections = 0;
  writes = 0;
  opens: string[] = [];
  /** When set, the next WRITE kills the connection (simulates a network drop). */
  dropNextWrite = false;

  constructor(private readonly options: TestServerOptions) {
    this.server = new Server({ hostKeys: [this.hostKey.private] }, (client) => this.onClient(client));
  }

  get port(): number {
    return (this.server.address() as AddressInfo).port;
  }

  listen(): Promise<void> {
    return new Promise((resolve) => this.server.listen(0, '127.0.0.1', () => resolve()));
  }

  close(): Promise<void> {
    for (const c of this.clients) {
      c.end();
    }
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  /** Closes every client connection abruptly. */
  dropAll(): void {
    for (const c of this.clients) {
      (c as unknown as { _sock: { destroy(): void } })._sock.destroy();
    }
  }

  private local(remotePath: string): string {
    const normalized = path.posix.normalize('/' + remotePath);
    return path.join(this.options.root, ...normalized.split('/').filter(Boolean));
  }

  private onClient(client: Connection): void {
    this.connections++;
    this.clients.add(client);
    client.on('close', () => this.clients.delete(client));
    client.on('error', () => undefined);
    client.on('authentication', (ctx) => {
      if (ctx.username !== this.options.username) {
        ctx.reject();
        return;
      }
      if (ctx.method === 'password' && this.options.password !== undefined && ctx.password === this.options.password) {
        ctx.accept();
        return;
      }
      if (ctx.method === 'publickey' && this.options.authorizedKey) {
        const allowed = utils.parseKey(this.options.authorizedKey);
        if (!(allowed instanceof Error) && !Array.isArray(allowed) && ctx.key.algo === allowed.type && ctx.key.data.equals(allowed.getPublicSSH())) {
          if (!ctx.signature) {
            ctx.accept();
            return;
          }
          if (ctx.blob && allowed.verify(ctx.blob, ctx.signature, ctx.hashAlgo) === true) {
            ctx.accept();
            return;
          }
        }
      }
      ctx.reject();
    });
    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept();
        session.on('sftp', (acceptSftp) => this.serveSftp(acceptSftp()));
      });
    });
  }

  private serveSftp(sftp: SFTPWrapper): void {
    const handles = new Map<number, number>();
    let nextHandle = 0;
    const handleOf = (buf: Buffer) => handles.get(buf.readUInt32BE(0));
    const attrs = (st: fs.Stats) => ({ mode: st.mode, uid: st.uid, gid: st.gid, size: st.size, atime: Math.floor(st.atimeMs / 1000), mtime: Math.floor(st.mtimeMs / 1000) });
    const fsError = (reqid: number, err: NodeJS.ErrnoException) =>
      sftp.status(reqid, err.code === 'ENOENT' ? STATUS_CODE.NO_SUCH_FILE : err.code === 'EACCES' ? STATUS_CODE.PERMISSION_DENIED : STATUS_CODE.FAILURE);
    const readOnly = (p: string) => {
      const prefix = this.options.readOnlyPrefix;
      const normalized = path.posix.normalize(p);
      return prefix !== undefined && (normalized === prefix || normalized.startsWith(prefix + '/'));
    };

    sftp.on('REALPATH', (reqid, p) => {
      const abs = path.posix.normalize(p.startsWith('/') ? p : '/' + p);
      sftp.name(reqid, [{ filename: abs, longname: abs, attrs: {} as never }]);
    });
    const stat = (reqid: number, p: string) => {
      try {
        sftp.attrs(reqid, attrs(fs.statSync(this.local(p))));
      } catch (err) {
        fsError(reqid, err as NodeJS.ErrnoException);
      }
    };
    sftp.on('STAT', stat);
    sftp.on('LSTAT', stat);
    sftp.on('MKDIR', (reqid, p) => {
      if (readOnly(p)) {
        sftp.status(reqid, STATUS_CODE.PERMISSION_DENIED);
        return;
      }
      try {
        fs.mkdirSync(this.local(p));
        sftp.status(reqid, STATUS_CODE.OK);
      } catch (err) {
        fsError(reqid, err as NodeJS.ErrnoException);
      }
    });
    sftp.on('OPEN', (reqid, filename, flags) => {
      if (readOnly(filename)) {
        sftp.status(reqid, STATUS_CODE.PERMISSION_DENIED);
        return;
      }
      try {
        const fd = fs.openSync(this.local(filename), utils.sftp.flagsToString(flags) ?? 'r');
        const id = nextHandle++;
        handles.set(id, fd);
        this.opens.push(filename);
        const buf = Buffer.alloc(4);
        buf.writeUInt32BE(id, 0);
        sftp.handle(reqid, buf);
      } catch (err) {
        fsError(reqid, err as NodeJS.ErrnoException);
      }
    });
    sftp.on('WRITE', (reqid, handle, offset, data) => {
      const fd = handleOf(handle);
      if (fd === undefined) {
        sftp.status(reqid, STATUS_CODE.FAILURE);
        return;
      }
      if (this.dropNextWrite) {
        this.dropNextWrite = false;
        this.dropAll();
        return;
      }
      const write = () => {
        try {
          fs.writeSync(fd, data, 0, data.length, offset);
          this.writes++;
          sftp.status(reqid, STATUS_CODE.OK);
        } catch (err) {
          fsError(reqid, err as NodeJS.ErrnoException);
        }
      };
      if (this.options.writeDelayMs) {
        setTimeout(write, this.options.writeDelayMs);
      } else {
        write();
      }
    });
    sftp.on('FSTAT', (reqid, handle) => {
      const fd = handleOf(handle);
      if (fd === undefined) {
        sftp.status(reqid, STATUS_CODE.FAILURE);
        return;
      }
      sftp.attrs(reqid, attrs(fs.fstatSync(fd)));
    });
    sftp.on('FSETSTAT', (reqid) => sftp.status(reqid, STATUS_CODE.OK));
    sftp.on('SETSTAT', (reqid) => sftp.status(reqid, STATUS_CODE.OK));
    sftp.on('CLOSE', (reqid, handle) => {
      const id = handle.readUInt32BE(0);
      const fd = handles.get(id);
      if (fd !== undefined) {
        fs.closeSync(fd);
        handles.delete(id);
      }
      sftp.status(reqid, STATUS_CODE.OK);
    });
  }
}
