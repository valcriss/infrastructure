# Infrastructure · Feuille de route MCP et mises à jour automatiques

**État** — Release 0.0.47 (PR #28, tag, images GHCR) déployée en production (sauvegarde `infra-pre-0047-*`, `/mcp` 401 avec défi Bearer, découverte OAuth 200, `/` et `/api` protégés, agent reconnecté, droits MCP inchangés) : modification ciblée `network` dans `preview_change` et refus explicite des valeurs masquées `***`. Avant : Release 0.0.46 (PR #26, tag, images GHCR) déployée en production (sauvegarde `infra-pre-0046-*`, `/mcp` 401 avec défi Bearer, découverte OAuth 200, `/` et `/api` protégés, agent reconnecté, migration 039 appliquée, droits MCP inchangés) ; recette serveur du Lot 09 et de cases du Lot 07 faite sur console et agent jetables (monserveur), nettoyée ; prochain passage du planificateur affiché. Lots 09 (outils MCP sécurité et remédiation) et 10 (écran « MCP & IA », guide d’exploitation) implémentés en local sur la branche `valcriss-mcp-lot-09` : tests PostgreSQL, recette navigateur locale ; recette sur agent réel et release 0.0.46 à faire. Lots 04 et 05 implémentés (code, tests locaux, recette serveur sur console et agent jetables, 40 outils MCP) ; release 0.0.45 (PR #24, tag, images GHCR) déployée en production, MCP toujours en lecture seule pour daniel. Avant : release 0.0.44 (PR #23, tag, images GHCR) déployée en production (console + agent) avec MCP activé en lecture seule pour le compte daniel ; Lot 02 : bornes, erreurs structurées et `get_operation` (20 outils), routeur Traefik et application Authentik dédiée en production. Implémentation locale sur la base `f34dc77`+. 19 outils MCP, simulations persistantes, préparation Web, déploiement et retour supervisés, campagnes réelles (migrations 037–038) avec attente des scans, retour automatique unique, suspension et anti-boucle. Lot 08 recetté sur monserveur (Gitea HTTPS, Trivy, déploiement, webhook, retour automatique) sur stack jetable, nettoyée. Bloqués (externes) : vérification de restauration auprès d’un fournisseur réel et déploiements sans intervention. Authentik réel et recette Docker complète restent ouverts. Production : MCP actif (`/mcp` 401 sans jeton, découverte OAuth publiée), déploiements sans intervention toujours désactivés.

**Lecture des cases** — Une case cochée couvre le périmètre écrit sur sa ligne. Les tests locaux utilisent PostgreSQL jetable, des JWT de test et des doubles pour le registre et les agents. Les recettes sur serveur et les validations dans Claude et ChatGPT restent ouvertes. Les cases mixtes ont été scindées le 21 décembre 2026. Leur nombre ne mesure pas un pourcentage d’avancement.

| Périmètre | Vérifications reproductibles |
|---|---|
| MCP, droits, outils | [Test client SDK, JWT, périmètres et campagnes](packages/console/src/mcp/server.integration.test.ts) et [contrat des outils](docs/mcp.md) |
| Modes, migrations et sauvegardes | [Automatisation et migration 032](packages/console/src/automation.integration.test.ts), [restauration Git](packages/console/src/backup.integration.test.ts) |
| Versions, digests et CVE | [Sélection par application](packages/console/src/update-preview.test.ts), [contrôles avant préparation](packages/console/src/update-preflight.test.ts) |
| Planification et validation Web | [Reprise, annulation et création de révision](packages/console/src/update-simulations.integration.test.ts). L’interface compile, sa recette visuelle reste à faire. |
| Déploiement supervisé | [Guide d’exploitation](docs/exploitation.md), [supervision](packages/console/src/update-rollouts.ts), [autorisations Web](packages/console/src/users.integration.test.ts), [webhook simulé](packages/console/src/notifications.integration.test.ts) |

**Objectif V1** — Depuis Claude et ChatGPT, administrer les applications Docker via un MCP distant protégé par Authentik, de la création au retrait. La console doit aussi pouvoir gérer les mises à jour sans conversation IA active.

**Prochaine action** — Révision 32 Authentik/Traefik par l’utilisateur ou son client avec `preview_change` de type `network` (retour arrière release : `IMAGE_TAG=0.0.46`). Avant : Release 0.0.46 livrée (retour arrière : `IMAGE_TAG=0.0.45`). Restent ouverts : reconstruction d’images personnalisées, dates détaillées Web, rendu navigateur de la carte « prochain passage », remédiation réelle (registre géré public). Avant : Cases du Lot 07 faisables en réel, recette Lot 09 sur console et agent jetables (monserveur), release 0.0.46 par PR avec sauvegarde et retour arrière. Lots 04/05 · Validation réelle dans Claude et ChatGPT des nouveaux outils (donner d’abord à daniel les droits `create` et `updates` dans `MCP_CONFIG` si les outils d’écriture sont souhaités), puis recette de l’adoption et de Traefik. Lot 02 · Validation avec les comptes réels : créer un compte console pour akadmin puis ajouter sa grant dans `MCP_CONFIG`, connecter Claude puis ChatGPT, valider jetons, rotation et révocation (procédure dans `docs/mcp.md`). Puis Lot 08 · Recette réelle de l’interruption de campagne et de la panne d’agent sur stack jetable, puis fournisseur de sauvegarde réel (action humaine). Ensuite Lot 09. Conserver les déploiements sans intervention désactivés.

## Mode d'emploi pour chaque intervenant

1. Lire ce fichier, vérifier le commit courant et les modifications locales. Consulter le journal avant de reprendre un lot.
2. Indiquer le lot en cours, les dépendances et la prochaine action en tête de ce fichier. Préserver les décisions et le travail des autres intervenants.
3. Après chaque vérification, mettre à jour les cases du lot et le journal dans la même livraison. Scinder une ligne mixte en éléments vérifiés et éléments restants sans supprimer de critère. Distinguer les tests locaux, la recette sur serveur et l’activation en production.
4. Mettre à jour ce document avec chaque livraison. Ajouter au journal la date, le lot, la référence du changement, les tests et leurs résultats, les blocages et la suite. Exclure les secrets, jetons et données sensibles.
5. Si une décision change, consigner la raison et adapter les critères de recette concernés. Vérifier les contrats MCP et OAuth en vigueur au moment de l'implémentation.

## Décisions fonctionnelles

- **Une application correspond à une stack Compose.** Le mode global initial est **Automatique**. Chaque application existante ou nouvelle hérite par défaut du mode global. Une exception locale peut uniquement réduire l'autonomie. Le retour à l'héritage supprime l'exception.
- **Aucun mode par service**, y compris dans la base, l'API, le MCP et l'interface. Les règles existantes par image ou service servent à choisir les versions admissibles (même tag, patch, mineure, majeure, expression régulière et tags ignorés).
- Les analyses restent individuelles. Une campagne prépare un plan par application, avec une seule révision cohérente pour les changements de configuration. Un risque bloquant sur un service suspend le plan entier. Un changement de digest à tag constant doit aussi être traçable.
- La console applique les mêmes permissions et règles métier depuis le Web et le MCP. Le planificateur fonctionne dans le backend sans dépendre de Claude, de ChatGPT ou d'une session utilisateur.
- Le mode automatique concerne les mises à jour. Il ne donne aucun droit supplémentaire au client MCP pour créer, supprimer ou modifier une application.

| Mode effectif | Comportement |
|---|---|
| Automatique | Appliquer les versions admissibles après contrôles, y compris les majeures si la politique les autorise et si la compatibilité est établie. |
| Semi-automatique | Appliquer les patchs admissibles. Soumettre les autres changements à validation, y compris les changements de digest dont le niveau est inconnu. |
| Assisté | Préparer et présenter le plan. Attendre la validation de l'application avant tout déploiement. |
| Manuel | Signaler les versions disponibles. Analyser et déployer à la demande uniquement. |

Le mode effectif est le moins permissif entre le global et l'exception éventuelle. Afficher la source du mode. Une suspension globale ou locale prime sur l'automatisation et conserve les réglages. Une demande explicite reste soumise aux permissions et aux contrôles de sécurité.

### Réglages initiaux proposés, à valider avant activation

Vérification toutes les 6 h, déploiement entre 3 h et 5 h dans un fuseau explicite, délai de publication de 48 h, versions instables exclues, un déploiement à la fois, observation pendant 5 min, notifications de succès et d'échec. Scan Trivy préalable, blocage si les CVE critiques augmentent. En cas de données insuffisantes, de migration irréversible ou de sauvegarde requise indisponible, suspendre pour examen. Retour automatique uniquement si compatible et autorisé par le mode.

La première mise en production se fait en simulation avant d'ouvrir l'exécution planifiée. Cette précaution de déploiement ne change pas le mode par défaut.

## 01 · Inventaire et contrat

- [x] Comparer [README](README.md), [OpenAPI](docs/openapi.json), [exemples](docs/api-exemples.md) et routes réellement enregistrées. Distinguer capacités existantes, adaptations et fonctions nouvelles, en particulier pour les mises à jour et les remédiations.
- [x] Relever sur `monserveur` la version réelle, les réseaux et le routage. Repères du premier inventaire à revérifier : console `0.0.43`, `/home/ubuntu/dockers/infra/docker-compose.yml`, `/home/ubuntu/store/config/traefik/dynamic.yml`, `studio.asterie.eu/mcp` et `auth.asterie.eu`. Ne pas recopier les identifiants de Studio.
- [x] Documenter les outils disponibles, les services appelés, les droits et les contrôles dans [la matrice MCP](docs/mcp.md).
- [ ] Compléter la matrice avec les confirmations et tests des outils encore à développer. Recenser le parc géré, observé et les composants de la console.
- [x] Tester une stack jetable multiservice, un tag mutable, une référence privée simulée et une migration bloquante.
- [ ] Compléter les scénarios avec un registre privé réel, une image personnalisée et un agent indisponible.

**Sortie attendue** — Écarts documentés et scénario de recette reproductible sans agir sur les applications de production.

## 02 · Serveur MCP et OAuth

- [x] Intégrer le SDK TypeScript MCP dans Fastify avec Streamable HTTP, activation par configuration, limite de corps et pagination des listes. Vérifier le client SDK sur loopback.
- [x] Borner la durée et les réponses de tous les outils. Compléter les erreurs structurées et le suivi asynchrone par identifiant d’opération.
- [x] Exposer `https://infra.asterie.eu/mcp`. Dans Traefik, router précisément ce chemin et les deux chemins de découverte ci-dessous vers la console avec priorité sur le routeur Web. Conserver le middleware Authentik existant sur le reste du site. *(Routeur `infra-mcp` publié en production, TLS valide, `/` et `/api/v1` toujours redirigés vers Authentik. La console 0.0.43 ne contient pas MCP : réponses non MCP tant qu'elle n'est pas redéployée avec `MCP_CONFIG`.)*
  - `/.well-known/oauth-protected-resource`
  - `/.well-known/oauth-protected-resource/mcp`
- [x] Préparer une application Authentik dédiée. *(Créée en production : `infra-mcp`, comptes `akadmin` et `daniel` uniquement, découverte, S256 et JWKS vérifiés. Écarts avec Studio : identifiant client = audience, trois scopes `infra:*`, renouvellement 24 h au lieu de 30 j, `plain` annoncé par Authentik. Enregistrement dynamique et clients réels non éprouvés.)* Vérifier pour chaque client les méthodes d'enregistrement prises en charge, les URL de retour exactes, la découverte, OAuth avec PKCE S256, le MFA, le renouvellement et la révocation. Documenter les éventuels écarts avec Studio.
- [x] Servir les deux métadonnées publiques et le défi HTTP 401 Bearer. Vérifier sur JWT locaux la signature, l’émetteur, l’audience, l’expiration, le client et les permissions.
- [ ] Valider le profil des jetons d’accès Authentik, la rotation des clés et la révocation avec les deux clients réels.
- [x] Associer explicitement l'identité stable de l'émetteur et du sujet à un compte actif de la console. Refuser les comptes inconnus ou désactivés. Préserver la connexion Web, les sessions et les jetons API existants.

**Recette** — Claude et ChatGPT découvrent le serveur et se connectent séparément. Un jeton Studio, expiré ou destiné à une autre ressource est rejeté. L'accès Web conserve sa protection.

## 03 · Permissions, secrets et audit

- [x] Appliquer le rôle local, les scopes et les listes d’hôtes et de stacks aux outils disponibles. Tester les refus et une campagne contenant une cible interdite.
- [ ] Mutualiser davantage avec auth.ts et vérifier les accès indirects et la révocation des droits après mise en file.
- [x] Séparer lecture, création et mises à jour. Aucun secret administrateur partagé, terminal ou socket Docker exposé par le MCP.
- [ ] Ajouter les permissions de modification générale, déploiement et suppression en conservant les restrictions administrateur.
- [x] Limiter les champs renvoyés dans les listes et les opérations. Tester l’absence de Compose et de données hors périmètre.
- [ ] Filtrer les secrets dans les futurs outils de configuration, variables, fichiers, différences, exports, logs et erreurs. Gérer les références secrètes et les contenus non fiables.
- [x] Limiter create_stack à une liste de services et images explicites sans montage, build, réseau hôte ou option privilégiée.
- [ ] Contrôler le Compose complet, les privilèges, montages, périphériques, espaces de noms, builds et réseaux à la création, à l’import, à la restauration et au déploiement.
- [x] Réserver la préparation à une session Web opérateur, vérifier la cible et la révision, recalculer le dernier plan et refuser expiration, modification ou rejeu.
- [ ] Lier toutes les autres validations critiques à leur plan, cible, identité, révision et expiration. Exiger un administrateur pour la destruction.
- [x] Auditer les appels métier MCP et les simulations avec acteur, action, cible et résultat. Tester les refus de périmètre et les doublons.
- [ ] Compléter les refus avant appel, décisions, révisions et corrélations entre campagnes, scans et déploiements. Vérifier la confidentialité de tous les journaux.

## 04 · Consultation et diagnostic

- [x] Lister les hôtes et applications avec état, services, consommation CPU et mémoire, numéros de révision et mises à jour détectées.
- [x] Exposer le détail des agents, les réseaux disponibles, la configuration filtrée et le contenu des révisions. (`get_host`, `get_stack_config`, `list_revisions`, `get_revision` avec différence ; secrets masqués.)
- [x] Lister l’historique des opérations par application sans exposer de journal brut.
- [x] Ajouter logs bornés et filtrables, séries de métriques, healthchecks, alertes et détail des opérations. Distinguer données absentes, agent hors ligne et panne applicative. (`get_logs`, `get_metrics`, `get_health`, `list_alerts`, `get_operation` ; diagnostic `no_data` / `agent_offline` / `application_failure` / `healthy`. Recette serveur : agent arrêté, logs indisponibles, état « dernier connu ».)
- [x] Vérifier qu'une application observée reste en lecture seule jusqu'à son adoption explicite et qu'un lecteur ne peut effectuer aucune mutation. (Tests locaux et recette serveur : un lecteur ne voit aucun outil d’écriture ; `list_projects` ne fait que lister.)

**Recette** — Depuis chaque client, identifier une application défaillante et retrouver ses logs, ses métriques et sa dernière opération sans révéler de secret.

## 05 · Cycle de vie complet des applications

- [x] Réutiliser createStack, listApplications et les services de versions, scans et opérations avec des schémas MCP.
- [ ] Finaliser la mutualisation des routes de stacks, projets et analyse Compose, puis documenter leurs nouveaux outils.
- [x] Créer une première révision multiservice via MCP avec validation backend du nom, de l’hôte et du contenu généré. Tester le doublon et l’absence de déploiement.
- [x] Accepter et prévisualiser un Compose complet, vérifier ports, réseaux, volumes et domaines (`preview_stack_creation`, garde Compose : privilèges, montages, socket Docker, réseaux hôte refusés ; tests locaux et recette serveur). Adoption d’un projet existant (`adopt`) : tests locaux seulement, recette réelle non faite (les projets de monserveur ne sont pas touchés).
- [x] Modifier Compose, variables, environnement, fichiers associés, images, healthchecks et configuration Traefik. Prévisualiser les différences et identifier les dépendances externes, dont la protection Authentik. (`preview_change` / `apply_change` liés à l’acteur, la stack, la révision et au condensat, 15 min. Traefik : tests locaux seulement, la console jetable n’a pas de Traefik ; le refus « Traefik indisponible » est vérifié.)
- [x] Préparer une révision multiservice unique avec expectedRevision, sans déployer. Refuser les révisions en attente et les plans modifiés.
- [x] Ajouter clés d’idempotence et suivi asynchrone au déploiement MCP. (Recette serveur : rejeu sans doublon, clé réutilisée sur une autre stack refusée.)
- [x] Déployer, démarrer, arrêter, redémarrer, suivre le résultat, abandonner une révision ou restaurer puis redéployer une révision antérieure. (Recette serveur sur stack jetable : déploiement des révisions 1 et 2, arrêt, démarrage, redémarrage, abandon refusé pour la révision en service, abandon puis restauration d’une autre, agent hors ligne refusé sans effet.)
- [ ] Présenter le plan de retrait et le sort des données persistantes. Fait : `get_removal_plan` en lecture seule (recette serveur). Reste : annulation, confirmation indépendante, retrait et suppression, réservés au Web / administrateur (aucun outil de destruction côté MCP).

**Recette** — Créer une application multiservice depuis Claude, la modifier depuis ChatGPT, vérifier son état, restaurer une révision et la retirer. Un appel répété ne crée aucun doublon.

## 06 · Politique d'automatisation par application

- [x] Ajouter les migrations dans `packages/console/migrations/`, les types partagés, la persistance du mode global, de l'exception facultative par application, des suspensions temporaires et de leur motif. Préserver les politiques de versions existantes.
- [x] Centraliser le calcul du mode effectif dans le code partagé et l’utiliser dans l’API, le MCP, le Web et les simulations planifiées. Tester les 16 combinaisons, le plafond à l’écriture et son durcissement.
- [x] Lire et modifier les modes, restaurer l’héritage, suspendre globalement ou localement et gérer reprise et expiration. Restreindre l’écriture globale Web aux administrateurs.
- [x] Lister les exceptions et les pauses locales actives dans les paramètres Web et via list_update_exceptions. Tester la remontée d’une exception pour le périmètre OAuth autorisé.
- [ ] Vérifier la prise en compte immédiate de la pause avant tout déploiement réel.
- [x] Inclure les politiques dans la sauvegarde Git, lire les anciens formats et vérifier la restauration sur une console vierge.
- [x] Tester explicitement la migration d’une installation antérieure peuplée, avec des règles par service déjà en place.

**Recette** — Une application à trois services possède un seul sélecteur. Une exception manuelle survit aux changements globaux. Le retour à l'héritage suit immédiatement le global. Aucun outil n'accepte un mode par service.

## 07 · Détection, comparaison et préparation des mises à jour

- [x] Réutiliser [image-watch.ts](packages/console/src/image-watch.ts), [image-routes.ts](packages/console/src/image-routes.ts) et [candidate-routes.ts](packages/console/src/candidate-routes.ts). Lister les mises à jour, forcer une vérification, proposer des versions, ignorer ou rétablir un tag et modifier les règles de sélection existantes.
- [x] Tester les tags mutables, une image partagée entre deux services et une référence privée simulée. Refuser les références épinglées et signaler les builds à reconstruire.
- [ ] Vérifier sur agents réels les registres privés, les images partagées entre applications et la reconstruction des images personnalisées. Recette serveur (console et agent jetables) : registre privé authentifié (registry:3, htpasswd, anonyme refusé 401), test d’accès OK, déploiement avec tirage authentifié, vérification de versions, republication du tag détectée (`update_available`, contenu changé) ; image partagée par deux applications (`sharedWith`). **Reste** : reconstruction des images personnalisées sur agent réel.
- [x] Comparer tags, digests, plateforme et date de création OCI. Bloquer les migrations majeures, les versions incertaines et les erreurs du registre.
- [ ] Vérifier la date de publication effective et les notes de version disponibles. Approfondir les risques de migration.
- [x] Demander un scan par manifeste et vérifier son contenu avant préparation. Comparer les CVE introduites, résolues et corrigeables. Distinguer scans absents, incomplets, périmés et résultats valides.
- [ ] Vérifier le parcours Trivy réel sur agent, afficher les dates détaillées dans le Web et refaire les vérifications avant déploiement. Recette serveur : scans Trivy 0.76.1 réels sur l’agent (nginx alpine fin de vie, alpine 3.24, image d’un registre privé authentifié), lus par MCP. **Reste** : dates détaillées dans le Web et revalidation avant déploiement réel.
- [x] Produire un plan par application avec versions, risques, blocages, mode, état Git et données non vérifiées. Exposer simulation et historique MCP.
- [ ] Évaluer la restauration des données, déterminer les possibilités de retour et vérifier le plan avec des sauvegardes applicatives réelles.

**Recette** — Un patch admissible et une migration bloquante dans la même application donnent un seul plan suspendu. Aucune mise à jour partielle ne démarre.

## 08 · Exécution automatique et campagnes en V1

- [x] Planifier les simulations dans PostgreSQL avec fuseau, plage 3 h–5 h, exclusions, verrou consultatif, reprise et déduplication quotidienne. Tester le changement d’heure.
- [x] Fenêtres configurables (`UPDATE_WINDOW_START_HOUR`, `UPDATE_WINDOW_END_HOUR`, passage de minuit) et délai de publication (`UPDATE_PUBLICATION_DELAY_HOURS`). Tests locaux PostgreSQL.
- [x] Respecter les limites des files de scans pendant les campagnes d’exécution : attente jusqu’à 45 min des scans manquants (reprise via `retry_after`, 429 ignorés, expiration), vérifiée en local sur PostgreSQL puis sur serveur avec de vrais scans Trivy. Le planificateur quotidien n’exécute jamais : seule une campagne explicite d’un administrateur déploie.
- [x] Mettre en file des simulations ordonnées pour plusieurs applications. Tester annulation, arrêt au premier blocage, historique et reprise.
- [x] Exécution réelle côté code (migration 037, `POST /api/v1/updates/campaigns`, rapport `GET …/{campaign}` et `get_update_campaign`) : une application à la fois, délai entre applications, arrêt au premier échec ou retour arrière, rapport consolidé. Tests locaux PostgreSQL avec lanceur simulé.
- [x] Campagne réelle jusqu’au déploiement sur agent réel (recette monserveur, console et agent jetables, 2026-12-21) : Gitea HTTPS avec CA jetable, sauvegarde Git poussée, contrôle de versions, scans Trivy du courant et du candidat, image candidate, déploiement, stabilité et webhook. Correctif trouvé en recette : la révision préparée est poussée dans Git avant le lancement (`syncBackup`).
- [x] Recontrôler le plan avant création de la révision et tester un manifeste remplacé entre simulation et validation.
- [x] Déploiement supervisé · Revérifier la révision, le plan, les manifestes, le rôle admin actif, l’hôte, les healthchecks, les pauses et la synchronisation Git. Exiger une attestation datée de restauration. Tester les refus avant envoi sur PostgreSQL.
- [ ] Pour les déploiements sans intervention, vérifier les sauvegardes applicatives auprès de leur fournisseur et revalider toutes les conditions au départ. Tester les courses avec les autres opérations. **Bloqué (externe)** : dépend du même fournisseur et d’une décision humaine d’activation en production.
- [x] Conserver les digests source et cible dans les simulations et distinguer sauvegarde Git et données applicatives.
- [x] Résoudre le digest source par plateforme dans le registre et vérifier sa correspondance avec l’image observée avant préparation. Tester le refus d’une mauvaise variante et d’un manifeste absent.
- [x] Images de retour : nettoyage d’hôte refusé (`rollback_images_required`) pendant un déploiement supervisé ou 24 h après une attention. Migration à risque (hors patch ou digest) bloquée sans attestation de restauration fraîche (`service:restore_unverified`). Tests locaux ; test dédié `update-recovery.test.ts` pour la porte `service:restore_unverified`.
- [ ] Vérifier la procédure de restauration auprès d’un fournisseur de sauvegarde réel (l’attestation reste déclarative). **Bloqué (externe)** : aucun fournisseur de sauvegarde applicative n’est branché à la console ; exige un fournisseur réel et une action humaine de restauration.
- [x] Tester le déploiement supervisé via OperationsService avec agent simulé. Suivre les identifiants des images et les healthchecks pendant cinq minutes, persister le résultat et émettre la notification.
- [x] Confirmer le déploiement complet sur agent réel, le suivi des erreurs, la stabilité et la réception du webhook (recette serveur : `succeeded (stable)`, `updates.finished` reçu en HTTPS sans secret).
- [x] Après échec confirmé, tester le retour déclenché par un administrateur vers les images épinglées antérieures et les cinq minutes de surveillance. Refuser un second retour et un résultat inconnu après redémarrage.
- [x] Retour automatique unique vers la révision source (attestation de la campagne), suspension locale de l’application avec diagnostic et notification, anti-boucle (`recent_failure` 24 h). Vérifié en local sur PostgreSQL et sur agent réel (healthcheck négatif sur candidat : retour, `restored`, application suspendue, nouvelle campagne ignorée).
- [x] Tester sur PostgreSQL avec agent simulé les pauses, l’agent hors ligne, l’arrêt en cours d’opération, le mauvais identifiant d’image, le healthcheck négatif, le délai expiré et un retour en échec sans nouvelle tentative.
- [x] Vérifier qu’une double demande concurrente ne produit qu’un envoi, qu’une réplique manquante bloque le succès et qu’un lecteur, opérateur ou appel anonyme ne peut lancer le déploiement ou le retour supervisé.
- [x] Tester la livraison de l’événement updates.finished avec un transport simulé et son absence lorsque l’événement est désactivé. Documenter la procédure de retour supervisé.
- [x] Scénarios locaux PostgreSQL : les quatre modes (manual, assisted, semi, automatic) ne créent jamais de déploiement, hôte hors ligne inclus, annulation de campagne et migration non réversible bloquée sans restauration vérifiée.
- [ ] Recette sur agent réel de l’interruption d’une campagne en cours et de la panne d’agent pendant un déploiement (non exécutées sur monserveur) ; actions volontairement destructrices à planifier avec un opérateur.

**Recette** — Une campagne simulée explique chaque décision. Une campagne réelle sur applications jetables s'exécute une seule fois et laisse un historique exploitable, même après reconnexion du client.

## 09 · Sécurité des images et remédiation

- [x] Consulter les résultats Trivy, les écarts de vulnérabilités et les correctifs sur les candidats. Lancer et suivre le scan d’un manifeste précis par MCP ou depuis un plan Web.
- [x] Exposer la file globale, le détail des risques acceptés et les scans des images en service par application via MCP. Protéger les décisions administratives. Fait en local : `get_scan_queue`, `list_risk_acceptances` (lecture seule, aucun outil de décision), `get_stack_image_scans` ; tests PostgreSQL.
- [x] Reprendre [remediation-routes.ts](packages/console/src/remediation-routes.ts). Vérifier l'éligibilité, lancer, suivre, annuler, examiner les résultats, identifier les applications concernées et prévisualiser une révision corrigée. Fait en local : éligibilité, liste, détail avec provenance, cibles filtrées, `start_remediation` et `cancel_remediation` (stacks `*` requises), `preview_remediation_revision`. Recette serveur : refus réel d’une image alpine fin de vie (`conflict`), éligibilité réelle d’une image alpine 3.24 (19 CVE corrigeables) bloquée faute de registre géré (`canStart:false`).
- [x] Faire passer toute révision corrigée par les contrôles de l'application cible. Vérifier le résultat par un nouveau scan et conserver la provenance de l'image. Fait en local : plan lié à l’acteur, la stack, la révision et au digest, contrôle Compose, création sans déploiement (`deployed:false`), provenance. **Reste (bloqué)** : une remédiation réelle de bout en bout exige le registre géré de la console derrière Traefik avec un nom de domaine public et Let’s Encrypt ; impossible sans modifier le routage de production, donc non exécutée.

**Recette** — Une image partagée par deux applications ayant des modes différents produit deux décisions indépendantes. Une remédiation ne contourne aucune validation.

## 10 · Interface et documentation

- [x] Ajouter « Paramètres → MCP & IA » avec activation, URL à copier, état OAuth, clients autorisés, droits, périmètres, validations, audit et révocation. Distinguer les actions locales de celles gérées dans Authentik. Fait : écran réservé aux administrateurs, API `/api/v1/mcp/*`, révocation locale (migration 039) distincte d’Authentik ; recette navigateur locale réussie (affichage, copie, révocation, audit).
- [x] Intégrer les réglages globaux, le sélecteur unique par application, les exceptions locales, les pauses et la simulation aux vues Vue. Vérifier compilation et typage.
- [ ] Afficher le prochain passage et vérifier le rendu et les interactions sur navigateur. Fait : `GET /api/v1/updates/schedule` (`nextWindowOpening`, test unitaire), carte « Prochain passage » dans Sécurité des images, vérifiée sur console jetable (monserveur : fuseau Europe/Paris, fenêtre 3–5 h, prochain passage 2026-12-22T02:00Z). **Reste** : rendu navigateur de cette carte.
- [x] Afficher les cinq dernières simulations, les tags, digests, écarts de CVE et blocages. Séparer règles de sélection et mode de l’application.
- [x] Présenter dans le Web les états du déploiement supervisé, les échecs et le retour, avec validation réservée aux administrateurs. Vérification du typage Vue.
- [ ] Valider le parcours dans le navigateur et présenter les résultats consolidés des campagnes réelles. Partiel : écran MCP validé sur navigateur local ; résultats consolidés des campagnes réelles non faits.
- [x] Documenter la configuration locale, les scopes, les outils et le routage proposé. Actualiser le README et régénérer OpenAPI.
- [x] Compléter le guide d’exploitation, les procédures Claude et ChatGPT, la configuration Authentik, le diagnostic, la récupération et la désactivation. Fait dans docs/mcp.md (Claude, ChatGPT, Authentik, diagnostic, récupération, désactivation).

## 11 · Recette et mise en production sur monserveur

- [x] Exécuter `npm run lint`, `npm run typecheck`, `npm test` et `npm run build` avec les prérequis du dépôt. Consigner versions, résultats et tests non exécutés. Vérifier les migrations et la restauration sur une copie de test.
- [ ] Préparer sauvegardes, versions d'images, configuration Traefik et Authentik, procédure de retour et accès de secours indépendant du MCP. Vérifier la compatibilité console/agents.
- [ ] Déployer la version candidate avec exécution planifiée en simulation. Vérifier TLS, découverte, protection des autres routes, accès refusés, connexion, renouvellement et révocation pour chaque client.
- [ ] Exécuter les recettes 04 à 09 sur des applications jetables. Tester la création, le diagnostic, les permissions et la confirmation de suppression depuis les deux clients. Vérifier l'audit côté console.
- [ ] Examiner la simulation du parc existant et les exceptions avant activation. Activer progressivement les déploiements, surveiller le premier cycle et vérifier les notifications ainsi que la pause globale.
- [ ] Documenter le retour opérationnel en cas d'incident : suspendre le planificateur, couper le MCP, révoquer les accès concernés, restaurer le routage et la version compatible, contrôler l'interface et les agents.

**V1 terminée** — Les deux clients ont passé la recette, les contrôles de sécurité sont vérifiés, le cycle automatique a été observé et la procédure de récupération a été testée. Consigner les preuves et les éventuelles réserves dans le journal.

## Suites à cadrer séparément

- [ ] Mise à jour de la console et de ses agents via un mécanisme indépendant capable de reprendre après coupure du MCP. Les exclure des campagnes ordinaires tant que ce mécanisme manque.
- [ ] Création automatique d'applications, fournisseurs et politiques Authentik via des droits dédiés. Distinguer cette intégration de l'authentification OAuth du MCP incluse en V1.
- [ ] Sauvegardes applicatives avancées, restauration des volumes et bases de données, exercices de migration et de reprise.

## Journal de reprise

| Date ou repère | Lot | Changement et vérification | Suite |
|---|---|---|---|
| Base `1d8f05a` | Cadrage | Inventaire initial du dépôt et lecture du routage sur monserveur. Document créé, aucun code déployé. | 01 · Inventaire et contrat |
| 2026-12-21 | 01 | Vérifié en lecture seule sur monserveur : console et agent 0.0.43, Authentik 2026.11.0, réseau admin_edge, découverte Studio et règles Traefik. | Recette locale OAuth |
| 2026-12-21 | 02–05 | Test PostgreSQL jetable réussi (src/mcp). Découverte, initialisation SDK, JWT local, comptes désactivés, hôtes filtrés, listes et création de deux services sans déploiement. [Contrat](docs/mcp.md). | Vérifier les claims Authentik réels. |
| 2026-12-21 | 06, 10 | Migration 033, types partagés, 4 routes REST, carte Vue globale et locale et politique MCP. Les 18 tests ciblés MCP, automatisation, sauvegarde et OpenAPI passent. Le planificateur reste inactif. | Valider le retour Git complet et la simulation. |
| 2026-12-21 | 04–07 | 32 tests ciblés réussis dont restauration Git sur console vierge, lecture des anciens formats et simulation multiservice. Client SDK connecté sur loopback avec JWT de test. | Recette de bout en bout avec registres et agents. |
| 2026-12-21 | 11 | Node 24 Alpine avec PostgreSQL 17 jetable, 825 tests réussis, 28 ignorés, aucun échec. Sous Windows les tests de proxy et de message TLS dépendent de la plateforme. Build, typecheck, lint, docker compose config et git diff --check réussis. Audit production sans alerte après mise à jour de cross-spawn et Vite. | Vérifier les tests conditionnels, l’interface et la recette OAuth réelle. |
| 2026-12-21 | 07 | Migration 034, téléchargement MCP par digest de plateforme et cache par manifeste. Test SDK et PostgreSQL réussi pour deux digests successifs du même tag, les règles de sélection, les tags ignorés et le refus au lecteur. | Vérifier les écarts Trivy et les plans. |
| 2026-12-21 | 07 | Neuf tests ciblés réussis. Comparaison des couples CVE et paquet, refus des scans incomplets ou périmés et des manifestes remplacés. La date de création OCI ne prouve pas la date de publication. | Ajouter les campagnes simulées. |
| 2026-12-21 | 08 | Migrations 034 et 035. Deux tests PostgreSQL et horloge locale réussis, avec reprise, déduplication, pause, arrêt sur blocage et annulation. Aucun ordre Docker. | Recette de préparation Web. |
| 2026-12-21 | 06, 07, 08, 10, 11 | Migration 032 peuplée vers 035 et seconde exécution vérifiées sur schéma isolé. Préparation Web vérifiée sur deux services, refus du rejeu, du plan expiré et du tag déplacé. Les cases mixtes ont été scindées après revue du code et des tests. | Recette navigateur et agents réels. |
| 2026-12-21 | 06–11 | Revue des 86 cases, dont 38 vérifiées et 48 ouvertes. Suite finale Linux Node 24.24.0, PostgreSQL 17.11, 834 réussites et 28 tests ignorés (console e2e et registry-accounts, agent verify, registry-gc, terminal, patcher et executor). Build, typecheck, lint, audit npm production, validation Compose et liens locaux vérifiés. | Tests avec agents réels et recette Web à effectuer. |
| 2026-12-21 | 08 | Neuf tests de prévalidation et de simulation réussis sur PostgreSQL jetable. Vérification du manifeste source, y compris les index multi-architecture. | Revalider avant envoi et surveiller les déploiements. |
| 2026-12-21 | 08 | Migration 036, réservation transactionnelle et suivi persistant. Cinq scénarios de simulation et déploiement supervisé réussis sur PostgreSQL 17 avec agent simulé, dont trois parcours de déploiement. | Câbler les contrôles Web et éprouver les échecs. |
| 2026-12-21 | 08, 10 | Dix tests de planification et supervision réussis avec PostgreSQL isolé, dont mauvais digest, healthcheck négatif, rupture de suivi et échec du retour. Les 38 tests notifications, OpenAPI et stacks passent. | Relancer les suites complètes et documenter les limites. |
| 2026-12-21 | 08, 10, 11 | 46 cases cochées et 48 ouvertes après séparation des vérifications locales et réelles. 845 tests réussis sous Linux Node 24 et PostgreSQL 17, 28 tests conditionnels ignorés. Les 12 scénarios de simulation et supervision passent. Build, typecheck, lint, audit de production et validation Compose réussis. | Agent réel, interface Web, fournisseur de sauvegarde et campagnes autonomes restent à valider. |
| 2026-12-21 | 08 | **Tests locaux** : migration 037, fenêtres et délai configurables, campagne PostgreSQL (ordre, délai, un seul déploiement, arrêt sur échec, rapport, échec de lancement), refus de nettoyage pendant un déploiement ; typecheck, lint et build réussis. Échecs locaux Windows préexistants et sans lien (sauvegarde Git, message TLS, proxy Trivy). **Recette serveur (monserveur)** : lecture seule puis projet Compose `lot08r` jetable (images construites depuis la branche, sous-réseau 10.250.77.0/24, port loopback) avec PostgreSQL 17, console et agent réels. Migrations 001–037 appliquées, enrôlement réel, déploiement d’une stack à deux services, refus sans session (401), sans attestation (400) et avec attestation périmée (409), campagne bloquée proprement sans contrôle de versions (`missing_check`, aucun conteneur modifié). Tout a été supprimé ensuite (conteneurs, volumes, réseau, images, dossiers). **Production** : aucune modification, console 0.0.43 intacte, rien activé. | Campagne réelle jusqu’au déploiement : Git HTTPS jetable, contrôle de versions, scans, image candidate. |
| 2026-12-21 | 08 | **Tests locaux** : migration 038, attente des scans (429, reprise, expiration 2 h), retour automatique unique, suspension et notification sans fuite, anti-boucle `recent_failure`, quatre modes sans exécution, porte `restore_unverified` ; typecheck, lint, build et 20 tests ciblés réussis (échecs Windows préexistants hors sujet). **Recette serveur (monserveur, projet jetable `lot08e`)** : Gitea HTTPS avec CA, sauvegarde Git, webhook HTTPS, scans Trivy réels. Deux défauts trouvés et corrigés : dossier de scan de l’agent (configuration) et poussée Git de la révision préparée avant lancement. Campagne complète sur deux services Redis avec healthcheck : déploiement, stabilité, `updates.finished` reçu. Second scénario (healthcheck négatif sur le candidat) : échec détecté, retour automatique unique, `restored`, application suspendue, nouvelle campagne ignorée. Tout nettoyé (conteneurs, volumes, réseau, images, dossiers) ; production et workspace intacts. **Production** : rien modifié ni activé. | Bloqué (externe) : restauration auprès d’un fournisseur de sauvegarde réel et déploiements sans intervention. Reste : interruption et panne d’agent réelles. |
| 2026-12-21 | 02 | **Tests locaux** : bornes 20 s et 200 000 caractères, erreurs structurées, get_operation, revalidation du compte après mise en file ; tests MCP, typecheck et lint réussis. **Recette serveur / production (autorisée pour ce service)** : lecture seule de Traefik et Authentik, puis ajout du routeur infra-mcp (sauvegarde dynamic.yml.pre-infra-mcp-20261221) : / et /api/v1 redirigés vers Authentik, Studio inchangé, TLS valide. Création de l'application et du fournisseur Authentik infra-mcp (additif, 18 → 19 applications), liaison à akadmin et daniel, OTP une seule fois (flux de connexion), renouvellement 24 h. **Non fait** : console de production non redéployée, MCP_CONFIG non défini, connexion Claude et ChatGPT et révocation réelle (comptes de l'utilisateur requis). | Activation avec accord, puis validation réelle des jetons. |
| 2026-12-21 | 02 | **Production** : release 0.0.44 (PR #23 fusionnée, CI verte, tag, images). Sauvegarde préalable (base, compose, .env, Traefik) puis déploiement console + agent ; `MCP_CONFIG` avec une grant lecture seule (daniel ; create/updates désactivés). Incident : la variable était collée à une autre ligne du `.env` (MCP inactif, /mcp 404) ; corrigé, MCP actif : `/mcp` 401 avec `WWW-Authenticate`, découverte OAuth JSON sur les deux chemins, `/` et `/api/v1` toujours protégés par Authentik, Studio et TLS inchangés, agent connecté. Pas de retour arrière nécessaire. **Ouvert** : compte console pour akadmin (absent, donc pas de grant), connexion Claude/ChatGPT et validation des jetons par l’utilisateur. |
| 2026-12-21 | 02 | **Production** : première connexion ChatGPT refusée (`redirect_uri_no_match`), URL vue `https://chatgpt.com/connector/oauth/1A5vvOOyIYv6` (propre au connecteur). Ajout en correspondance stricte de cette URL et de `https://platform.openai.com/apps-manage/oauth` ; types d’octroi du fournisseur vides corrigés (`authorization_code`, `refresh_token`). Vérifié : les URL Claude et ChatGPT mènent au flux de connexion, une URL inconnue donne 400 ; PKCE S256, liaisons akadmin et daniel, 1 h/24 h inchangés. Ouvert : nouvel essai par l’utilisateur. |
| 2026-12-21 | 04 / 05 | **Tests locaux** : garde Compose, filtrage des secrets, plans liés à l'acteur et à la révision, idempotence, lecteur sans outil d'écriture (4 fichiers MCP, tsc et eslint propres ; échecs Windows préexistants hors périmètre). **Recette serveur** (console et agent jetables 0.0.45 locale sur monserveur, sous-réseau dédié car le pool Docker de l'hôte est saturé) : création multiservice, déploiement, modification, redéploiement, arrêt, démarrage, redémarrage, abandon et restauration, plan de retrait, Compose dangereux refusé, agent hors ligne, journal d'audit. Ressources jetables supprimées. **Production** : inchangée avant la release 0.0.45. | Release 0.0.45 puis validation réelle Claude/ChatGPT ; adoption et Traefik à recetter. |
| 2026-12-21 | 04 / 05 | **Production** : release 0.0.45 (PR #24, CI verte, tag, images). Sauvegarde préalable `/home/ubuntu/infra-pre-0045-<date>` (base, compose, .env), `IMAGE_TAG` 0.0.44 vers 0.0.45, console et agent sains ; `/mcp` 401 avec défi Bearer, découverte OAuth 200, `/` et `/api/v1` toujours redirigés vers Authentik, TLS valide. Retour arrière = `IMAGE_TAG=0.0.44` puis `docker compose up -d` (aucune migration ajoutée). | Validation réelle Claude/ChatGPT (procédure dans docs/mcp.md), droits create/updates de daniel à décider. |
| 2026-12-21 | 04 / 05 | **Production** : grant MCP de daniel élargi (`create` et `updates` à true, hôtes et stacks inchangés), sauvegarde `.env.pre-mcp-grant-<date>`, redémarrage de la seule console ; `/mcp` 401, découverte 200, `/` et `/api/v1` protégés. akadmin sans grant (pas de compte console), suppression toujours réservée au Web. Retour arrière : restaurer la sauvegarde puis `docker compose up -d console`. | Validation réelle Claude/ChatGPT des outils d'écriture. |
| 2026-12-21 | 09 / 10 | **Tests locaux** : 12 outils MCP sécurité (file de scans filtrée par hôtes, risques acceptés en lecture seule, remédiation avec plan lié et sans déploiement, secrets masqués dont `token=` en clair), API et écran « MCP & IA » (état sans secret, révocation locale migration 039, audit), OpenAPI régénéré ; tsc, eslint, build web et suite complète réussis sauf 10 échecs Windows préexistants (sauvegarde Git, TLS, scanner). **Recette navigateur locale** : console sur PostgreSQL jetable, affichage, révocation et audit vérifiés ; ressources supprimées. **Recette serveur et production** : non faites, production inchangée (0.0.45). | Recette Lot 09 sur agent réel, Lot 07 réel, release 0.0.46. |
| 2026-12-21 | 07, 09 | **Recette serveur** (console, agent, PostgreSQL, JWKS et registre privé jetables sur monserveur, `ipam.subnet` explicite, production intacte, tout supprimé) : outils MCP du Lot 09 (`get_scan_queue`, `get_stack_image_scans`, éligibilité, `start_remediation` refusé sur fin de vie), Trivy réel, registre privé authentifié, republication de tag détectée, image partagée (correctif `sharedWith`), `GET /api/v1/updates/schedule`. **Local** : tests PostgreSQL, tsc. **Production** : inchangée (0.0.45). | Release 0.0.46 |
| 2026-12-21 | 09 / 10 | **Production** : release 0.0.46 (PR #26, tag `0.0.46`, images GHCR) déployée après sauvegarde (base, compose, `.env`) ; console et agent 0.0.46 sains, `/mcp` 401 avec défi Bearer, découverte OAuth 200, `/` et `/api` toujours redirigés vers Authentik, migration 039 appliquée, droits MCP inchangés. Retour arrière non nécessaire (0.0.45 + table additive). | Validation réelle Claude/ChatGPT des nouveaux outils et de l'écran MCP |
| 2026-12-21 | 05 | **Diagnostic** : les outils de lecture renvoient le Compose avec `***` ; `KEY: ***` n’est pas du YAML valide (alias), d’où `compose_forbidden` / YAML invalide quand le client renvoie le texte masqué. **Correctif** : tout contenu contenant `***` est refusé explicitement (compose, variables, environment, file), jamais écrit ; nouvelle modification `network` (attributs de réseau d’un service, dont `gw_priority`) qui préserve les secrets. **Tests locaux** : PostgreSQL, tsc, eslint. **Recette serveur** : non faite séparément (tests PostgreSQL et CI). **Production** : release 0.0.47 déployée après sauvegarde (base, compose, `.env`), console et agent sains, `/mcp` 401, découverte OAuth 200, `/` et `/api` redirigés vers Authentik, droits MCP inchangés, stack Authentik/Traefik non touchée. | Utilisation réelle du type `network` par le client |
