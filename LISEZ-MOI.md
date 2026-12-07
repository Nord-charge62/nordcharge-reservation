# NordCharge – Réservation de pose de bornes (Netlify)

## Contenu
- public/index.html : la page que vos clients ouvrent (le lien à leur envoyer)
- public/admin.html : votre espace (https://votre-site.netlify.app/admin) : planning, ajout de réservation, envoi du lien
- netlify/functions/api.mjs : le moteur (créneaux, règle des km, enregistrement)
- netlify.toml, package.json : configuration Netlify

Les réservations sont stockées dans Netlify Blobs (inclus, rien à configurer).
Les adresses sont localisées avec l'API gratuite de l'IGN (France) et les km par la route avec OSRM.

## Mise en ligne (une seule fois, sur ordinateur)
Le glisser-déposer de Netlify ne fait pas fonctionner les fonctions : il faut passer par GitHub.

1. Créez un compte gratuit sur github.com, puis un nouveau dépôt (New repository), privé.
2. Dans le dépôt : "uploading an existing file", glissez TOUT le contenu de ce dossier
   (dossiers public et netlify compris), puis "Commit changes".
3. Sur app.netlify.com : Add new project > Import an existing project > GitHub > choisissez le dépôt.
   Laissez les réglages proposés et cliquez sur Deploy.
4. Project configuration > Environment variables > Add a variable :
   ADMIN_PASSWORD = un mot de passe de votre choix
5. Deploys > Trigger deploy > Deploy project (pour prendre en compte le mot de passe).
6. Ouvrez https://votre-site.netlify.app/admin, connectez-vous, réglez vos créneaux et vos km.
7. Envoyez https://votre-site.netlify.app à vos clients.

Pour modifier un fichier plus tard : modifiez-le sur GitHub, Netlify redéploie tout seul.

## Emails (optionnel)
Créez un compte gratuit sur resend.com, récupérez une clé API, puis ajoutez dans Netlify :
- RESEND_API_KEY = la clé
- EMAIL_ADMIN = votre adresse (vous êtes prévenu à chaque réservation)
- EMAIL_FROM = "Votre Entreprise <rdv@votredomaine.fr>" (domaine à valider chez Resend ;
  sans domaine validé, Resend n'envoie qu'à votre propre adresse)
Puis redéployez.

## Agenda
Dans /admin > Lien & agenda, copiez le lien agenda et abonnez-vous-y depuis Google Agenda ou l'iPhone :
les rendez-vous y apparaissent automatiquement (mise à jour toutes les quelques heures selon l'agenda).

_Mise en ligne : 07/12/2026_
