/** Raised when the user cancels an operation. */
export class CancelledError extends Error {
  constructor(message = 'Opération annulée') {
    super(message);
    this.name = 'CancelledError';
  }
}

/** The server presented a host key that is not trusted yet. */
export class UnknownHostKeyError extends Error {
  constructor(readonly host: string, readonly port: number, readonly fingerprint: string) {
    super(
      `Le serveur ${host}:${port} n'est pas encore approuvé (empreinte ${fingerprint}). ` +
        'Lancez « CursorSFTP : Tester la connexion » pour vérifier et approuver son empreinte.',
    );
    this.name = 'UnknownHostKeyError';
  }
}

/** The server presented a host key that differs from the expected one. */
export class HostKeyMismatchError extends Error {
  constructor(readonly host: string, readonly port: number, readonly expected: string, readonly actual: string) {
    super(
      `L'empreinte du serveur ${host}:${port} a changé (attendue ${expected}, reçue ${actual}). ` +
        'Connexion refusée : si le changement est légitime, utilisez « CursorSFTP : Oublier l\'empreinte du serveur » ou corrigez CursorSFTP.hostFingerprint.',
    );
    this.name = 'HostKeyMismatchError';
  }
}

/** A password or passphrase is needed but none is stored and the user could not be asked. */
export class MissingSecretError extends Error {
  constructor(readonly secret: 'password' | 'passphrase') {
    super(
      secret === 'password'
        ? 'Aucun mot de passe enregistré : utilisez « CursorSFTP : Définir le mot de passe ».'
        : 'La clé SSH est protégée et aucune passphrase n\'est enregistrée : utilisez « CursorSFTP : Définir la passphrase de la clé SSH ».',
    );
    this.name = 'MissingSecretError';
  }
}

/** Settings are missing or invalid. */
export class SettingsError extends Error {
  constructor(readonly problems: string[]) {
    super(problems.length > 0 ? `Réglages SFTP invalides : ${problems.join(' ')}` : 'SFTP n\'est pas configuré pour ce dossier.');
    this.name = 'SettingsError';
  }
}

interface ErrorLike {
  message?: unknown;
  code?: unknown;
  level?: unknown;
}

function fields(err: unknown): { message: string; code: unknown; level: unknown } {
  if (err && typeof err === 'object') {
    const e = err as ErrorLike;
    return { message: typeof e.message === 'string' ? e.message : String(err), code: e.code, level: e.level };
  }
  return { message: String(err), code: undefined, level: undefined };
}

const NETWORK_CODES = new Set(['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ECONNABORTED', 'ENOTCONN', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH']);

/** True when the error means the connection is (or should be considered) lost. */
export function isConnectionLost(err: unknown): boolean {
  const { message, code } = fields(err);
  if (typeof code === 'string' && NETWORK_CODES.has(code)) {
    return true;
  }
  return /no response from server|not connected|connection lost|channel open failure|socket (is )?closed|client is not connected|unable to start subsystem/i.test(message);
}

/** Turns any error into a short message a user can act on. Never includes secrets. */
export function describeError(err: unknown): string {
  if (
    err instanceof CancelledError ||
    err instanceof UnknownHostKeyError ||
    err instanceof HostKeyMismatchError ||
    err instanceof MissingSecretError ||
    err instanceof SettingsError
  ) {
    return err.message;
  }
  const { message, code, level } = fields(err);

  switch (code) {
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return 'Hôte introuvable : vérifiez CursorSFTP.host et votre connexion réseau.';
    case 'ECONNREFUSED':
      return 'Connexion refusée : le serveur n\'écoute pas sur ce port (vérifiez CursorSFTP.port).';
    case 'ETIMEDOUT':
      return 'Le serveur ne répond pas (délai dépassé).';
    case 'EHOSTUNREACH':
    case 'ENETUNREACH':
      return 'Serveur injoignable : vérifiez votre réseau, VPN ou pare-feu.';
    case 'ECONNRESET':
    case 'EPIPE':
      return 'La connexion a été interrompue par le serveur ou le réseau.';
    case 'EACCES':
    case 'EPERM':
      return 'Accès refusé à un fichier local.';
    case 'ENOENT':
      return 'Fichier local introuvable (déplacé ou supprimé ?).';
    case 2:
      return 'Chemin distant introuvable : vérifiez CursorSFTP.remotePath.';
    case 3:
      return 'Permission refusée sur le serveur : l\'utilisateur ne peut pas écrire à cet endroit.';
    case 4:
      return 'Le serveur a refusé l\'opération (erreur SFTP générique : disque plein, chemin occupé par un fichier… ?).';
    default:
      break;
  }

  if (level === 'client-authentication' || /all configured authentication methods failed/i.test(message)) {
    return 'Authentification refusée : vérifiez l\'utilisateur, le mot de passe ou la clé SSH.';
  }
  if (/timed out while waiting for handshake/i.test(message)) {
    return 'Délai de connexion dépassé (CursorSFTP.connectTimeout).';
  }
  if (/bad passphrase|encrypted private (openssh )?key detected|passphrase/i.test(message) && /key|passphrase/i.test(message)) {
    return 'Impossible de déchiffrer la clé SSH : passphrase absente ou incorrecte.';
  }
  if (/cannot parse privatekey|unsupported key format|unable to parse/i.test(message)) {
    return 'Clé SSH illisible : vérifiez CursorSFTP.privateKeyPath (format OpenSSH ou PEM attendu).';
  }
  if (level === 'client-socket' || isConnectionLost(err)) {
    return 'La connexion au serveur a été perdue.';
  }
  if (level === 'protocol' || level === 'handshake') {
    return 'Échec de la négociation SSH avec le serveur (algorithmes incompatibles ?).';
  }
  return message ? `Erreur : ${message}` : 'Erreur inconnue.';
}
