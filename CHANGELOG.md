# Changelog

## 0.1.0

Première version.

- Réglages par dossier de workspace (hôte, port, utilisateur, dossier distant, mode d'envoi, chemins ignorés, clé SSH, empreinte du serveur, délai de connexion).
- Mot de passe et passphrase stockés dans le SecretStorage de l'éditeur.
- Envoi automatique `onSave` / `always` / `never`, sans doublon ni transfert concurrent.
- Commande et bouton « Envoyer tout le workspace » avec progression et annulation.
- Indicateur d'état de connexion dans la barre d'état et test de connexion.
