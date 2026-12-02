# CursorSFTP

Extension pour **Cursor** et **VS Code** qui envoie les fichiers d'un workspace vers un serveur **SFTP** : automatiquement à l'enregistrement, ou à la demande pour un fichier ou pour tout le workspace.

- Réglages par workspace (ou par dossier dans un workspace multi-racines).
- Mot de passe et passphrase stockés dans le trousseau du système via `SecretStorage`, jamais affichés ni journalisés.
- Trois modes d'envoi : `onSave`, `always`, `never`.
- Bouton et commande « Envoyer tout le workspace », avec progression et annulation.
- État de la connexion dans la barre d'état (`déconnecté`, `connexion…`, `connecté`, `erreur`) et test de connexion.

## Installation

L'extension se distribue sous forme de fichier `.vsix`.

1. Construire le paquet (voir [Développement](#développement)) : `npm ci && npm run package` produit `cursorsftp-0.1.0.vsix`.
2. L'installer :
   - **VS Code** : palette de commandes → `Extensions: Install from VSIX...`, ou `code --install-extension cursorsftp-0.1.0.vsix`.
   - **Cursor** : palette de commandes → `Extensions: Install from VSIX...` (ou glisser le fichier dans la vue Extensions), ou `cursor --install-extension cursorsftp-0.1.0.vsix`.
3. Recharger la fenêtre si l'éditeur le demande.

Compatibilité : VS Code 1.85 ou plus récent, et les versions de Cursor basées sur ces versions. L'extension ne s'active que dans un **workspace approuvé** (Workspace Trust) et sur des dossiers locaux.

## Configuration

Ouvrez les réglages du workspace (`CursorSFTP : Ouvrir les réglages`) ou éditez `.vscode/settings.json` :

```jsonc
{
  "CursorSFTP.host": "example.com",
  "CursorSFTP.port": 22,
  "CursorSFTP.username": "deploy",
  "CursorSFTP.remotePath": "/var/www/mon-site",
  "CursorSFTP.uploadMode": "onSave",
  "CursorSFTP.ignore": [".git", ".svn", ".hg", "node_modules", ".vscode", ".DS_Store", "*.log", "dist/**"]
}
```

Puis enregistrez le mot de passe avec la commande **`CursorSFTP : Définir le mot de passe`**. Il n'est jamais écrit dans `settings.json`.

| Réglage | Défaut | Rôle |
| --- | --- | --- |
| `CursorSFTP.host` | `""` | Nom d'hôte ou IP du serveur, sans `sftp://`. |
| `CursorSFTP.port` | `22` | Port SSH (1–65535). |
| `CursorSFTP.username` | `""` | Utilisateur SSH. |
| `CursorSFTP.remotePath` | `""` | Dossier distant **absolu** qui correspond à la racine du dossier local. Il est créé au premier envoi s'il n'existe pas (si les droits le permettent). |
| `CursorSFTP.uploadMode` | `"onSave"` | `onSave`, `always` ou `never` (voir ci-dessous). |
| `CursorSFTP.ignore` | `.git`, `.svn`, `.hg`, `node_modules`, `.vscode`, `.DS_Store` | Chemins à ne jamais envoyer (voir ci-dessous). |
| `CursorSFTP.privateKeyPath` | `""` | Clé privée SSH (`~` et `${workspaceFolder}` acceptés). Si vide : authentification par mot de passe. |
| `CursorSFTP.hostFingerprint` | `""` | Empreinte attendue du serveur, format `SHA256:…` (`ssh-keygen -lf`). Si vide : demandée à la première connexion puis mémorisée. |
| `CursorSFTP.connectTimeout` | `10` | Délai maximal de connexion, en secondes. |
| `CursorSFTP.always.maxBatchSize` | `20` | Mode `always` : nombre de fichiers modifiés d'un coup au-delà duquel une confirmation est demandée. |
| `CursorSFTP.confirmWorkspaceUpload` | `true` | Confirmer avant d'envoyer tout le workspace. |
| `CursorSFTP.showEditorButton` | `false` | Bouton « Envoyer le fichier actif » dans la barre de titre de l'éditeur. |

Les réglages sont relus dès qu'ils changent ; une configuration invalide est signalée avec un message qui nomme le réglage fautif, et aucun envoi automatique n'est fait tant qu'elle n'est pas corrigée. Si aucun de `host`, `username` et `remotePath` n'est renseigné, l'extension reste silencieuse et masque ses éléments de barre d'état.

### Authentification et secrets

- **Mot de passe** : `CursorSFTP : Définir le mot de passe`. Lors d'une action manuelle (test, envoi), il est aussi demandé s'il manque. Il est enregistré dans `SecretStorage`, lié au dossier du workspace **et** au couple `utilisateur@hôte:port` : changer d'hôte ne renvoie jamais un ancien mot de passe à un autre serveur.
- **Clé SSH** : renseignez `CursorSFTP.privateKeyPath`. Si la clé est chiffrée, définissez sa passphrase avec `CursorSFTP : Définir la passphrase de la clé SSH` (stockée de la même façon).
- Les serveurs qui n'acceptent que `keyboard-interactive` reçoivent le mot de passe en réponse.
- `CursorSFTP : Effacer le mot de passe et la passphrase enregistrés` supprime les secrets du dossier.
- Les secrets ne sont jamais écrits dans le journal : chaque ligne passe par un filtre qui masque leur valeur.

### Vérification du serveur

À la première connexion à un serveur, l'empreinte de sa clé est affichée dans une fenêtre de confirmation. Une fois approuvée, elle est mémorisée ; si elle change plus tard, la connexion est **refusée** (comme `known_hosts`). `CursorSFTP : Oublier l'empreinte du serveur` permet d'accepter un changement légitime. Vous pouvez aussi fixer l'empreinte avec `CursorSFTP.hostFingerprint`.

Les envois automatiques n'affichent jamais cette question : si le serveur n'est pas encore approuvé, ils échouent avec un message invitant à lancer `CursorSFTP : Tester la connexion`.

### Modes d'envoi

- **`onSave`** : chaque fichier enregistré dans l'éditeur est envoyé.
- **`always`** : comme `onSave`, **et** les fichiers créés ou modifiés sur le disque par d'autres outils (git, compilation, génération…) dans le dossier du workspace sont envoyés. Garde-fous :
  - les événements sont regroupés pendant 750 ms ;
  - les chemins ignorés sont filtrés avant tout ;
  - si un lot dépasse `CursorSFTP.always.maxBatchSize` fichiers, une notification demande « Envoyer » ou « Ignorer » au lieu d'envoyer automatiquement ;
  - les **suppressions et renommages ne sont jamais propagés** ; rien n'est supprimé sur le serveur ;
  - l'observation dépend du watcher de l'éditeur, donc les dossiers exclus par `files.watcherExclude` ne sont pas vus.
- **`never`** : aucun envoi automatique ; seules les commandes manuelles envoient.

Dans tous les modes, les envois passent par une file unique par dossier : **un seul transfert à la fois**, un fichier déjà en attente n'est pas ajouté deux fois (dix enregistrements rapides donnent au plus un envoi en cours et un en attente), et un fichier dont la taille et la date de modification n'ont pas changé depuis son dernier envoi n'est pas renvoyé.

### Chemins ignorés

Chaque motif de `CursorSFTP.ignore` est relatif au dossier du workspace :

- sans `/` (`node_modules`, `*.log`, `.env`) : s'applique à n'importe quel niveau ;
- avec `/` (`dist/**`, `config/local.php`, `src/**/secret.txt`) : s'applique depuis la racine du dossier (`/` initial facultatif) ;
- un dossier ignoré l'est avec tout son contenu, et n'est même pas parcouru ;
- jokers : `*`, `**`, `?`, `[abc]`, `[a-z]`, `[!abc]`, `{a,b}` ;
- la négation `!` n'est pas prise en charge (signalée comme erreur de configuration).

Les liens symboliques ne sont jamais suivis ni envoyés, pour ne rien envoyer hors du workspace.

## Utilisation

### Barre d'état

- **`SFTP : déconnecté | connexion… | connecté | erreur`** : état de la connexion du dossier de l'éditeur actif. L'infobulle montre la cible, le mode et la dernière erreur. Un clic ouvre le menu (tester la connexion, envoyer, se déconnecter, secrets, réglages, journal).
- **`Envoyer`** : envoie tout le dossier du workspace.

### Commandes (palette, catégorie `CursorSFTP`)

| Commande | Effet |
| --- | --- |
| `Envoyer tout le workspace` | Liste les fichiers non ignorés, demande confirmation (réglable), puis les envoie un par un avec une notification de progression **annulable** (le fichier en cours est interrompu). Les échecs individuels sont comptés et l'envoi continue ; une perte de connexion est retentée une fois, puis l'envoi s'arrête avec un message clair. |
| `Envoyer le fichier actif` | Envoie le fichier ouvert (version enregistrée sur le disque), quel que soit le mode. |
| `Tester la connexion` | Ouvre une nouvelle connexion, vérifie l'authentification, le serveur et l'existence du dossier distant. |
| `Se déconnecter` | Interrompt les transferts en cours et ferme la connexion. |
| `Définir le mot de passe` / `Définir la passphrase de la clé SSH` | Saisie masquée, stockage sécurisé. |
| `Effacer le mot de passe et la passphrase enregistrés` | Supprime les secrets du dossier. |
| `Oublier l'empreinte du serveur` | Supprime l'empreinte mémorisée. |
| `Ouvrir les réglages` | Ouvre les réglages du workspace filtrés sur CursorSFTP. |
| `Afficher le journal` | Ouvre le canal de sortie « CursorSFTP ». |

### Erreurs et réseau

Les erreurs sont traduites en messages compréhensibles (hôte introuvable, connexion refusée, délai dépassé, authentification refusée, permission refusée, clé illisible, empreinte modifiée…). Un échec d'envoi automatique n'est notifié qu'une fois tant que le message ne change pas ; le détail reste dans le journal. Une connexion coupée est détectée (keepalive toutes les 15 s) et rouverte au prochain envoi.

À la désactivation de l'extension (fermeture de la fenêtre, désinstallation), les transferts en cours sont interrompus, la file d'attente est vidée et les connexions sont fermées.

### Limites connues

- Envoi uniquement : pas de téléchargement, de synchronisation bidirectionnelle ni de suppression distante.
- Pas d'agent SSH (`ssh-agent`, Pageant) ni de rebond (jump host) : mot de passe ou fichier de clé.
- Les permissions des fichiers ne sont pas recopiées : le serveur applique ses droits par défaut.
- Les workspaces distants ou virtuels (Remote SSH, vscode.dev…) ne sont pas pris en charge.

## Choix techniques

- **Bibliothèque SFTP : [`ssh2`](https://github.com/mscdex/ssh2)**, en JavaScript pur. Ses accélérateurs natifs (`cpu-features`, `sshcrypto.node`) sont optionnels et volontairement exclus du paquet : pas de module natif à compiler pour chaque version d'Electron, de système ou d'architecture, ce qui rend le `.vsix` identique pour VS Code et Cursor. `ssh2-sftp-client` a été écarté parce que sa version actuelle exige Node 22.12, plus récent que le Node embarqué par VS Code 1.85, et parce qu'un accès direct aux flux permet d'annuler un transfert en cours.
- Le code est bundlé avec **esbuild** dans `dist/extension.js` ; le paquet n'embarque pas `node_modules`.
- Le cœur (`src/core/`) n'importe pas `vscode` : validation des réglages, chemins, motifs ignorés, file d'attente, session SFTP. Il est testé directement contre un vrai serveur SFTP lancé dans le processus de test. `src/vscode/` et `src/extension.ts` relient ce cœur à l'éditeur.

## Développement

```bash
npm ci
npm run typecheck        # vérification TypeScript
npm test                 # tests unitaires + intégration (serveur SFTP local en mémoire, ~2 s)
npm run test:unit        # tests unitaires seuls
npm run test:integration # tests d'intégration seuls
npm run test:vscode      # tests de bout en bout dans un vrai VS Code (télécharge VS Code dans .vscode-test/)
npm run package          # produit cursorsftp-<version>.vsix
```

Sous Linux sans affichage, lancez les tests VS Code avec `xvfb-run -a npm run test:vscode`. Pour déboguer, ouvrez le dossier dans VS Code et lancez la configuration « Lancer l'extension » (F5).

Contenu des tests :

- `test/unit/` : validation des réglages, chemins locaux/distants (POSIX et Windows), motifs ignorés (dont la résistance aux motifs pathologiques), file d'attente sans doublon, masquage des secrets, messages d'erreur, parcours des dossiers, détection des clés chiffrées.
- `test/integration/` : session SFTP contre un serveur `ssh2` local : dossiers imbriqués, fichiers ignorés, doublons, envoi complet, annulation, échecs par fichier, permission refusée, reconnexion après coupure, mauvais mot de passe (et absence du mot de passe dans le journal), empreinte inconnue ou modifiée, clé chiffrée avec passphrase, erreurs réseau, arrêt.
- `test/vscode/` : activation dans VS Code, commandes et réglages déclarés, envoi à l'enregistrement, mode `never`, envoi du workspace.

Le champ `publisher` de `package.json` (`ritooon`) n'est utile que pour une publication sur une marketplace : adaptez-le avant de publier.
