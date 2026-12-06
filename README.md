# SnapBook ⚽

Le réseau social des joueurs FIFA / EA Sports FC : défis entre amis, matchs en direct sur Twitch, classements, tournois, messages, foot en direct et pronostics.

SnapBook est une web app : elle s'ouvre dans le navigateur et s'installe sur l'écran d'accueil du téléphone (Safari → Partager → « Sur l'écran d'accueil »).

## Comment c'est construit

| Partie | Rôle |
| --- | --- |
| `public/index.html` | Toute l'appli (écrans, design, logique) |
| `public/sw.js` | Installation, mode hors ligne et notifications |
| `public/vendor/` | Bibliothèque Supabase (version fixe, rangée dans l'appli) |
| `server.js` | Petit serveur Node : Twitch, foot, pronostics, notifications, assistant IA, paiements Premium |
| Supabase | Comptes, base de données et photos (règles de sécurité gérées dans Supabase) |
| Railway | Hébergement du serveur |

## Lancer SnapBook sur un ordinateur

Il faut Node.js 18 ou plus récent.

```bash
npm install
npm start
```

Puis ouvre http://localhost:3000. Sans les variables ci-dessous, l'appli affiche « Configuration manquante ».

## Variables à mettre dans Railway

**Obligatoires**

| Variable | À quoi ça sert |
| --- | --- |
| `SUPABASE_URL` | Adresse du projet Supabase |
| `SUPABASE_ANON_KEY` | Clé publique Supabase |
| `SUPABASE_SERVICE_KEY` | Clé secrète Supabase (reste sur le serveur, jamais dans l'appli) |

**Facultatives** (la fonction correspondante est désactivée si la variable manque)

| Variable | À quoi ça sert |
| --- | --- |
| `TWITCH_CLIENT_ID`, `TWITCH_CLIENT_SECRET` | Vérifier qui est en direct, retrouver les rediffusions des matchs |
| `FOOTBALL_DATA_KEY` | Scores, classements, pronostics et notifications de buts (football-data.org) |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | Notifications sur le téléphone |
| `ANTHROPIC_API_KEY`, `AI_MODEL` | Assistant IA du centre d'aide |
| `STRIPE_PAYMENT_LINK`, `STRIPE_PORTAL_LINK`, `STRIPE_WEBHOOK_SECRET`, `PREMIUM_PRICE` | Abonnement Premium |
| `AD_FILE`, `AD_LINK` | Pub affichée avant « Où regarder ? » (fichier dans `public/`, par défaut `pub.mp4`) |

## Mettre à jour l'appli

1. Modifie les fichiers et envoie-les sur GitHub.
2. Change le numéro `VERSION` en haut de `public/sw.js` (par exemple `snapbook-v3`), sinon les téléphones gardent l'ancienne version un moment.

## Protections du serveur

- En-têtes de sécurité sur toutes les pages (pas d'affichage dans un faux site, https obligatoire…).
- Nombre d'appels limité par minute et par adresse IP sur les routes `/api` (10 questions par minute pour l'assistant IA).
- Le webhook Stripe vérifie la signature de chaque message.
