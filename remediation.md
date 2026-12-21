# Remédiation des images Docker — Spécification fonctionnelle et technique

**Projet :** Infrastructure — Console Docker, sécurité et supervision  
**Statut :** proposition de fonctionnalité à implémenter, pas description d'un module existant  
**Date :** 11 novembre 2026  
**Document cible :** `remediation.md` à la racine du dépôt  
**Dépôt de référence :** https://github.com/valcriss/infrastructure

## 1. Objet et sources de vérité

Étendre la **phase 5 « Images et sécurité »**, actuellement centrée sur les scans Trivy, le suivi des versions et la comparaison des images, afin de **préparer, construire, vérifier, stocker et proposer au déploiement des images corrigées**. L'objectif est de proposer des correctifs aux **images déjà surveillées** par Infrastructure et non d'introduire une console Docker distincte.

Ce document est destiné à un développeur ou agent de développement IA. **Avant toute modification**, inventorier le code réel, les schémas DB, les opérations, les messages du protocole et les tests. Les noms de tables, routes, types et champs ci-dessous sont **proposés** : ils ne doivent pas être pris pour des composants existants. En cas de divergence, le **code actuel**, puis `README.md`, `docs/openapi.json`, `docs/adr/0001-architecture.md`, `docs/exploitation.md`, `docs/backlog.md` et `project.md` font référence. Ne pas recréer une fonctionnalité déjà implémentée.

Sources consultées dans le dépôt :
- [`README.md`](https://github.com/valcriss/infrastructure/blob/main/README.md) : état des fonctionnalités, images, sécurité, builds locaux, règles de révision et protection.
- [`docker-compose.yml`](https://github.com/valcriss/infrastructure/blob/main/docker-compose.yml) : services `console`, `agent`, `postgres`, réseau `internal` et volumes.
- [`docker-compose.agent.yml`](https://github.com/valcriss/infrastructure/blob/main/docker-compose.agent.yml) : déploiement d'agents sur d'autres hôtes.
- [`.env.example`](https://github.com/valcriss/infrastructure/blob/main/.env.example) : conventions des variables.
- [`docs/adr/0001-architecture.md`](https://github.com/valcriss/infrastructure/blob/main/docs/adr/0001-architecture.md) : monolithe modulaire, TypeScript, Vue, PostgreSQL, agent WebSocket et opérations typées.
- [`docs/exploitation.md`](https://github.com/valcriss/infrastructure/blob/main/docs/exploitation.md) : exploitation, TLS, registres privés, mise à jour et restauration.
- [`docs/api-exemples.md`](https://github.com/valcriss/infrastructure/blob/main/docs/api-exemples.md) : conventions API.
- [`docs/backlog.md`](https://github.com/valcriss/infrastructure/blob/main/docs/backlog.md) : phases et tests déjà réalisés.

### 1.1 Éléments existants à réutiliser

| Existant | Réutilisation pour la remédiation |
| --- | --- |
| Scans Trivy de l'agent, export `docker save`, cache persistant, file globale | Inventaire des vulnérabilités et scan avant/après ; ajout d'un artefact de rapport machine exploitable par le moteur de patch |
| Résultats associés au contenu de l'image et à la plateforme | Identité stable des images et déduplication |
| Liste des paquets avec correctifs, acceptation des risques | Éligibilité, contexte et bilan de remédiation ; ne pas effacer une acceptation |
| Page Images et onglet « Sécurité et versions » des stacks | Entrées UI vers le parcours de patch |
| Suivi d'images (digests, tags, registres privés) | Détection de changements de source et de nouveaux correctifs |
| Images personnalisées via `build/<service>/Dockerfile` | Harmoniser la notion d'image dérivée sans casser le flux existant |
| Stack/révisions, validation Compose, opérations persistantes | Proposition d'une nouvelle révision, puis déploiement explicite |
| Agent Docker via WebSocket sortant, actions typées | Exécution du patch sur un hôte équipé et autorisé |
| Gestion des registres et des identifiants chiffrés | Intégration d'un registre interne ou externe |
| Sauvegarde Git avec secrets `age` | Sauvegarder la **configuration** de remédiation, pas les blobs OCI ni les secrets |
| Rôles lecteur/opérateur/administrateur, audit | Autorisations et traçabilité |

**Contraintes techniques existantes :** backend/agent Node.js + TypeScript, frontend **Vue 3 + Vite + Tailwind** (pas Angular), PostgreSQL ; monolithe modulaire sans broker supplémentaire ; agent exécutant des actions typées uniquement, avec arguments structurés, délais et sorties bornées. La console reste protégée contre son propre redéploiement et celui de son agent.

## 2. Vision produit

Depuis une image vulnérable déjà surveillée, un utilisateur autorisé doit pouvoir :

1. Consulter les vulnérabilités **susceptibles d'être corrigées**, les contraintes techniques et les risques.
2. Demander une **préparation** du correctif sans toucher au conteneur en cours.
3. Laisser Infrastructure corriger l'image avec un moteur adapté (priorité aux paquets OS).
4. Exécuter un **nouveau scan Trivy sur les octets réellement produits**, comparer les résultats et recevoir un rapport intelligible.
5. Publier la nouvelle image sur la **registry OCI interne**, facultative, ou sur une registry externe configurée.
6. Proposer le digest corrigé à un service d'une **stack gérée**, sous forme de nouvelle révision ; l'opérateur choisit de déployer.
7. Retrouver l'historique, la provenance de la correction, les images encore utilisées et une possibilité de retour arrière.

**Invariants majeurs :** aucune mutation de l'image source ; aucun correctif appliqué à un conteneur en fonctionnement ; aucune application d'un patch sur la chaîne de patchs précédente ; aucune publication présentée comme validée avant vérification ; **aucun déploiement automatique dans le MVP** ; la révision et les mécanismes de protection existants demeurent l'autorité pour le déploiement.

## 3. Périmètre

### 3.1 MVP — phase R1 (priorité)

- Images **Linux** utilisées par des services de stacks **gérées** et déjà répertoriées par la console ; inclure les images observées pour consultation et préparation seulement, sans leur attribuer une capacité de déploiement tant qu'elles ne sont pas prises en charge.
- Patchs des vulnérabilités **OS** quand l'image, la distribution et le correctif sont pris en charge par le moteur.
- Moteur privilégié : **Project Copacetic (`copa`) + BuildKit**, sous réserve de validation de compatibilité réelle (versions et plateformes) et d'un prototype sur une image Alpine du parc. Les fonctions non prises en charge doivent être signalées, jamais simulées.
- Lancement manuel, préparation sur hôte choisi/éligible, file et quotas de construction.
- Scan de l'image produite, comparaison CVE et résultat `validé / partiel / refusé / échec` selon une politique explicite.
- **Registry OCI Distribution v3** facultative dans le Compose principal, stockage persistant, TLS et authentification via point d'accès prévu pour tous les hôtes ; alternative registry externe.
- Publication par référence immuable/digest ; remplacement de l'image du service dans **une nouvelle révision de stack** après accord explicite ; déploiement manuel via le flux existant.
- Historique et audit ; restrictions d'autorisation ; nettoyage prudent.

### 3.2 Itérations suivantes — phase R2

- Planification de la **préparation** des correctifs, sans déploiement automatique.
- Patch sur plusieurs architectures et composition de manifest lists lorsque chaque plateforme concernée est construite et validée.
- Vérifications applicatives optionnelles configurées par stack (healthcheck et tests HTTP opt-in, isolés).
- Gestion avancée de quotas, rétention et restauration des artefacts, notifications.
- Signature et attestations de provenance si l'environnement le permet.

### 3.3 Exploration — phase R3

- Remédiation des dépendances applicatives Node.js, Python et autres écosystèmes **seulement avec stratégies explicites**, analyse de compatibilité et tests. Les modifications de lockfiles ou installations npm dans une image compilée ne sont pas réputées sûres par défaut ; les changements majeurs sont soumis à approbation.
- Recommandation de versions officielles plus récentes comme alternative privilégiée à certains patchs locaux.
- Éventuel déploiement automatisé après conception d'une politique et de garde-fous spécifiques ; **hors MVP**.

### 3.4 Hors périmètre MVP

- Modifier les conteneurs en cours d'exécution, corriger un binaire applicatif arbitraire, promettre une image sans CVE, modifier les volumes de données, réécrire les Dockerfiles des éditeurs.
- Auto-redéploiement de `console-docker`, `console-docker-agent` ou des projets protégés.
- Assurer la haute disponibilité de la registry interne ; cela peut être apporté ultérieurement par un déploiement externe.
- Migration automatique des images de production vers une distribution ou version majeure différente.

## 4. Principes de remédiation et politiques

### 4.1 Classifier les vulnérabilités

Le détail Trivy distingue :

- Vulnérabilité OS avec correctif publié et moteur compatible : **candidate automatique**.
- Vulnérabilité applicative avec correctif : **non prise en charge automatiquement en R1** ; afficher `correction manuelle ou expérimentale`.
- Absence de correctif disponible : **non corrigeable actuellement**.
- Image non compatible, distribution EOL, architecture indisponible ou moteur en échec : **non applicable** et motif.
- Risque accepté via les mécanismes existants : préserver l'acceptation, sa justification et son expiration ; ne pas prétendre que l'acceptation vaut correction.

Une CVE peut apparaître sur plusieurs paquets ; distinguer le nombre de **vulnérabilités uniques**, le nombre de **constats par paquet** et le nombre de **paquets mis à jour**. Ne pas annoncer qu'un patch « corrige 11 CVE » avant la vérification du résultat. La gravité CVSS ne démontre pas à elle seule l'exploitabilité en production.

### 4.2 Politiques proposées

| Politique | Comportement |
| --- | --- |
| `os_safe` (défaut) | Correctifs OS compatibles et pris en charge ; rejeter les changements de version majeure de distribution ; préserver les métadonnées runtime |
| `os_all` (optionnelle, approbation) | Permet un éventail plus large de mises à jour OS connues et testées ; ne contourne pas les restrictions techniques |
| `app_experimental` (hors MVP) | Dépendances applicatives avec avertissement, environnement de test et validation renforcée |

Paramètres distincts : gravité minimale visée, traitement des CVE sans fix, seuil d'acceptation des **nouvelles** vulnérabilités (par défaut aucune de gravité élevée/critique), exiger ou non une baisse nette des constats, version officielle préférée, durée de rétention. Les seuils d'affichage existants ne doivent **pas** filtrer silencieusement les scans complets.

### 4.3 Bilan obligatoire

Le rapport avant/après affiche : image source (référence, digest, plateforme), image résultante (digest), moteur/version, base Trivy/version/date, vulnérabilités résolues, restantes, nouvelles, acceptées et non couvertes, liste des paquets modifiés, état des tests, horodatages, erreurs et limites. Les comparaisons doivent expliciter une éventuelle différence de base de vulnérabilités Trivy entre les deux scans.

## 5. Architecture d'intégration

```text
Navigateur Vue 3
  └─ Console HTTP/API + orchestrateur d'opérations (Node.js/TypeScript)
       ├─ PostgreSQL : patch jobs, rapports, artefacts, références, audit
       ├─ Module existant : images / Trivy / registry / stacks / revisions
       ├─ Registry interne facultative (OCI Distribution, même Compose)
       └─ WebSocket sortant des agents existants
            └─ Agent sur l'hôte cible
                 ├─ image source et informations Docker
                 ├─ préparation du rapport Trivy exploitable
                 ├─ moteur Copa + BuildKit isolé et borné
                 ├─ scan du résultat Trivy
                 └─ push vers la registry cible / retour des digests
```

**Ne pas ajouter un backend séparé ni un message broker**. Isoler logiquement `remediation` dans la console et l'agent, avec interfaces remplaçables `PatchEngine`, `ArtifactRepository`, `RegistryPublisher` et `PatchPolicyEvaluator`. Réutiliser l'infrastructure d'opérations persistantes, d'audit et de synchronisation Git de la console.

### 5.1 Prérequis / capacités des agents

L'agent doit annoncer au handshake ses capacités, dont `imagePatch`, versions de l'outil, architecture de l'hôte, BuildKit disponible, accès au registre, espace disque et contraintes. Une ancienne version d'agent reste compatible en lecture mais **ne peut pas recevoir un ordre de patch**. Ne pas envoyer de commande arbitraire ; utiliser des messages JSON strictement validés et versionnés.

Copa/BuildKit peuvent nécessiter une topologie distincte selon que l'image est seulement présente localement ou disponible dans une registry. Valider explicitement le parcours *image locale → BuildKit/Copa → image locale ou OCI → Trivy → registry*. Ne pas supposer que `docker save` est directement une entrée valide de Copa. Préférer les digests OCI, et ne pas créer une dépendance implicite à une registry publique.

### 5.2 Exécution sécurisée

- Séparer le runner de patch du conteneur Trivy existant, volontairement très restreint et sans socket Docker.
- Le runner possède les accès nécessaires à la construction, **mais jamais plus** : isoler son exécution, ses chemins, ses réseaux et son stockage ; examiner les implications d'un accès au démon Docker, équivalent à des privilèges root sur l'hôte.
- Épingler les versions et digests des outils ; vérifier leurs mises à jour et leur provenance.
- Aucune exécution de commandes arbitraires issues de l'image, du rapport Trivy ou de l'utilisateur au niveau du protocole agent ; arguments structurés, listes de paramètres autorisées, chemins canoniques et protégés contre les liens symboliques.
- Ne pas exécuter automatiquement les scripts applicatifs provenant de l'image à patcher ; reconnaître que les opérations de build sur contenu non fiable sont sensibles.
- Plafonds CPU/RAM/processus/espace disque/durée ; nettoyer les fichiers temporaires et credentials ; journaliser l'activité sans secrets.
- Vérifier l'image **résultante**, et non uniquement la sortie de Copa ; détecter les changements imprévus des éléments `ENTRYPOINT`, `CMD`, `USER`, `WORKDIR`, variables et labels, et signaler/empêcher les changements non autorisés. Les modifications de filesystem ne doivent pas altérer les volumes applicatifs.

## 6. Registry interne intégrée

### 6.1 Choix et déploiement

Proposer **OCI Distribution (`registry:3`)** comme service supplémentaire facultatif dans `docker-compose.yml`, utilisant un volume `registry-data` distinct. Éviter Harbor dans le MVP : la console fournit déjà l'interface utilisateur. La registry interne ne remplace **pas** la prise en charge existante de Docker Hub, GHCR et des registres privés.

L'activation par défaut reste un **choix de packaging à vérifier** : pour une installation neuve on peut activer la registry en profil Compose et la proposer dans l'assistant ; pour une installation existante, ne pas créer soudain un service exposé ou volumineux sans décision explicite. Le mode externe doit fournir les mêmes capacités fonctionnelles.

Exemple **indicatif uniquement**, à adapter au Compose réel et à valider sur une version `registry:3` épinglée :

```yaml
services:
  registry:
    image: registry:3
    restart: unless-stopped
    environment:
      REGISTRY_STORAGE_FILESYSTEM_ROOTDIRECTORY: /var/lib/registry
      REGISTRY_STORAGE_DELETE_ENABLED: "true"
    volumes:
      - registry-data:/var/lib/registry
    networks: [internal]
    profiles: [registry]
    # Pas de ports publics directs : un reverse proxy TLS/auth dédié
    # doit fournir une adresse joignable par les moteurs Docker distants.

volumes:
  registry-data:
```

**Attention :** `registry` sur le réseau Compose `internal` n'est pas joignable par les démons Docker des hôtes distants, ni nécessairement par le daemon de l'hôte local. Prévoir un hostname public/interne routable (`registry.exemple.fr`) avec HTTPS valide et une politique d'authentification appropriée. La configuration `REGISTRY_CA_FILE` de la console ne suffit pas à établir la confiance **des démons Docker/BuildKit de chaque hôte** : documenter et tester leur installation de CA. Aucun `insecure-registries` automatique et aucune exception TLS globale.

### 6.2 Authentification et configuration

- Provisionner un secret d'authentification et une identité de **publication** distincte des accès de **lecture** si le proxy/registre le permet ; ne pas dépendre d'une API de création de comptes que Distribution n'offre pas nativement.
- Distribution ne fournit pas seule une gestion avancée des comptes, politiques, quotas et UI ; le reverse proxy et la console doivent en assurer les parties nécessaires, ou l'utilisateur configure un fournisseur externe.
- Ne jamais afficher les secrets, les inclure dans les logs, le Compose exporté ou la sauvegarde Git.
- Utiliser les mécanismes existants de stockage chiffré des identifiants de registre et de transmission éphémère vers les agents, puis vérifier les droits réels de push/pull.
- Paramètres proposés : `registry.mode = disabled | internal | external`, URL canonique, namespace, politique de rétention, quota logique, état de connexion, CA. Toute modification du mode doit offrir un aperçu des images concernées.
- Autoriser plusieurs agents à tirer des images via la même URL ; si l'instance est inaccessible, ne jamais déclarer le déploiement prêt.

### 6.3 Tags, digests et provenance

Nommage recommandé, avec encodage déterministe du dépôt d'origine pour éviter les collisions :

```text
registry.exemple.fr/infrastructure/patched/<source-id>:<version>-patch.<n>
```

Le **digest** (`repo@sha256:…`) est la référence d'autorité pour la révision de stack ; le tag est un alias lisible. Conserver `sourceRegistry`, `sourceRepository`, `sourceTag`, `sourceDigest`, `platform`, `patchVersion`, `patchDigest`, `toolVersions`, `scanIds`, `createdAt` et le lien vers la stack/service. Pour une image à plusieurs plateformes, ne publier une liste multi-arch que lorsque les plateformes annoncées sont effectivement construites et vérifiées. Tags de correctifs immuables par politique ; jamais d'écrasement silencieux.

### 6.4 Stockage, rétention et suppression

- Afficher taille logique, nombre d'artefacts et espace réellement occupé lorsque mesurable ; différencier les deux.
- Marquer comme **protégés** tous les digests référencés par les révisions actives, les révisions conservées pour retour arrière et les opérations en cours ; prendre en compte les hôtes temporairement hors ligne.
- La suppression doit être en deux temps : mise en attente, vérification des références, suppression de manifestes selon capacités du registre, puis garbage collection dans une fenêtre compatible avec les écritures.
- Dans Distribution, la suppression de manifestes ne garantit pas la récupération immédiate de l'espace ; documenter le GC et ses précautions. Ne jamais supprimer les blobs à l'aveugle dans le volume.
- Fournir sauvegarde/restauration du volume OCI **hors sauvegarde Git** ; tester le redémarrage et la récupération après perte de données. En cas d'indisponibilité de registry, les conteneurs existants continuent normalement mais les nouveaux pulls peuvent échouer.
- Exclure le volume registry du nettoyage des volumes Docker inutilisés de l'hôte et des routines agressives : identifier précisément les ressources protégées ; ne pas présumer que la protection actuelle s'étend automatiquement à ce nouveau service.

## 7. Parcours fonctionnels

### 7.1 Préparer un patch

1. Sur la page Images ou dans « Sécurité et versions », afficher `Préparer un correctif` pour une image dont le scan est exploitable et l'agent éligible.
2. L'opérateur choisit une politique de patch et, si nécessaire, un hôte ; le système propose d'abord une version officielle corrigée si une alternative adéquate est connue.
3. Vérifier à nouveau le digest source et la plateforme, les droits, l'espace, les capacités agent, la version de l'outil, la disponibilité du correctif et du registre cible.
4. Créer un `patchJob` persistant, idempotent, lié au digest exact ; aucun conteneur en fonctionnement n'est modifié.
5. Récupérer un rapport Trivy complet/compatible **sans dégrader** les limites et la sécurité des scans existants ; si nécessaire, effectuer une capture locale spécifique au patch.
6. Exécuter Copa/BuildKit, produire un artefact temporaire, conserver l'identité d'origine et les métadonnées.
7. Rescanner l'artefact, comparer les résultats, détecter les régressions et enregistrer le rapport.
8. Montrer le résultat : échec, partiel, validé par la politique ou validation insuffisante. **Ne pas confondre un scan favorable avec la compatibilité applicative.**
9. Autoriser ensuite la publication explicite (ou publication automatique en zone de staging interne, si isolée et sans déploiement ; **à décider**), puis l'utilisation facultative dans une stack.

### 7.2 Publier

- Vérifier authentification et disponibilité du registre ; contrôler que le digest à publier est le digest scanné, sans mutation depuis la validation.
- Pousser l'image, relire le manifeste/digest depuis le registre et vérifier la plateforme. Enregistrer l'URL immuable et le résultat d'opération.
- Rejeter toute collision de tag pointant vers un contenu différent ; proposer un nouveau numéro de patch.
- En cas de push partiel, laisser un état récupérable et nettoyer les artefacts non référencés après délai.

### 7.3 Proposer une nouvelle révision de stack

- Pour un service **géré** utilisant l'image source, afficher « Utiliser l'image corrigée ».
- Modifier uniquement la référence d'image (ou la variable qui la pilote) en conservant le Compose, les commentaires, les secrets et la logique actuelle d'édition YAML. Vérifier l'impact si une variable est utilisée par plusieurs services.
- Capturer `expectedRevision` ; sur conflit `409`, demander de relire la dernière révision ; ne pas écraser d'autres changements.
- Créer une révision **non déployée** ; laisser le déploiement aux routes et mécanismes existants.
- Respecter les protections de projet, les vérifications Compose, le verrou par stack, les identifiants de déploiement et les digests.
- Après déploiement, afficher l'état réel observé/healthcheck, distinct du succès du patch ; rendre possible le redéploiement d'une ancienne révision si son digest est toujours conservé. Aucun rollback implicite des données applicatives.

### 7.4 Images observées

Une image d'une application **observée** peut être inspectée et éventuellement patchée à la demande si les droits et conditions sont réunis, mais **pas redéployée** par Infrastructure sans « Prendre en charge » et création d'une stack gérée. Ne pas tenter de reconstituer un Compose depuis des variables sensibles ou un conteneur en cours.

### 7.5 Évolution d'une image officielle

Si le digest source change ou si une version officielle corrige les CVE, l'ancienne image patchée demeure traçable ; elle n'est jamais repatchée en chaîne. Proposer soit la version officielle, soit **un nouveau patch construit depuis le nouveau digest officiel**, puis nouveau scan complet et nouvelle révision proposée.

## 8. Données et états — proposition

### 8.1 Modèle métier

- `RemediationJob` : ID, demandeur, hôte/exécuteur, image source/digest/plateforme, politique, statut, dates, tentative, idempotency key, erreurs expurgées, opération associée.
- `RemediationArtifact` : ID, job, registre cible, dépôt/tag/digest, plateforme, taille, statut (`temporary`, `validated`, `published`, `rejected`, `deleted`), références de stacks et échéance de rétention.
- `RemediationReport` : IDs des scans avant/après, base Trivy, paquets modifiés, CVE corrigées/restantes/nouvelles, écarts, verdict, rapport condensé/API et artefact détaillé sécurisé à durée bornée.
- `RemediationPolicy` : politique effective globale et éventuelle surcharge par image/service, version, contraintes de validation et règles de publication.
- `RegistryConfig` : configuration non sensible et références aux secrets ; utiliser le schéma de registry existant autant que possible.

Normaliser les identifiants des paquets et vulnérabilités (écosystème, nom, version, CVE/GHSA) pour éviter les décomptes incorrects. Lier chaque patch à un **digest** et une **plateforme**, pas seulement à un tag mutable.

### 8.2 Machine à états proposée

```text
queued -> preparing -> patching -> scanning -> evaluating
                                             |          |
                                             v          v
                                          failed     validated / partial / rejected
                                                         |
                                                         v
                                                  publishing -> published
```

`cancel_requested`/`cancelled` lorsque possible ; `unknown` si la connexion est perdue et que le résultat réel est indéterminé. Ne pas relancer aveuglément un push ou un build après une coupure ; réconcilier l'état par ID de travail et digest avant de réessayer. Le modèle d'opération existant `pending|running|succeeded|failed|unknown` reste la couche externe ; ces étapes sont un **détail métier**, pas une réécriture des opérations.

### 8.3 Concurrence, quotas et idempotence

- Éviter deux patchs concurrents pour le même `(sourceDigest, platform, policyVersion, patchEngineVersion)` sauf relance explicitement demandée.
- Concurrence initiale : **un build par hôte**, plafond global configurable, priorité aux opérations déjà en cours ; scans Trivy restent dans la file contrôlée actuelle sans paralélisation implicite.
- Différencier `scan`, `patch`, `publish`, `deploy` ; interdire les collisions avec déploiement/nettoyage du même hôte lorsque les ressources ou digests seraient affectés.
- Toutes les opérations longues exposent progression persistante, logs expurgés, annulation avant les étapes irréversibles et reprise contrôlée. Les demandes agent respectent la version du protocole et le mécanisme anti-rejeu/expiration existants.

## 9. API HTTP proposée (à intégrer à l'OpenAPI existant)

Préfixe `/api/v1`, mêmes conventions d'authentification, schémas, erreurs et audit que l'existant. **Routes indicatives** : l'implémentation doit valider les conflits éventuels avec le router actuel et régénérer `docs/openapi.json` depuis les schémas, en conservant le test de non-dérive.

| Méthode | Route suggérée | Usage |
| --- | --- | --- |
| `GET` | `/images/{imageId}/remediation/eligibility` | Compatibilité moteur, paquets éligibles, hôtes et motifs d'exclusion |
| `POST` | `/images/{imageId}/remediations` | Créer une opération de patch sur digest/plateforme/politique figés ; `202` + `operationId` |
| `GET` | `/remediations` | Liste filtrable par image, hôte, état |
| `GET` | `/remediations/{id}` | Suivi, rapport, artefact, provenance |
| `POST` | `/remediations/{id}/cancel` | Annulation si possible |
| `POST` | `/remediations/{id}/publish` | Publication du résultat validé ; `202` |
| `POST` | `/remediations/{id}/propose-stack-revision` | Créer une nouvelle révision pour le service géré ciblé, avec `expectedRevision` |
| `GET` | `/registry/status` | Santé, mode, connectivité, informations non sensibles |
| `GET/PUT` | `/settings/remediation` | Paramètres/politiques réservés à l'administrateur |
| `GET` | `/registry/artifacts` | Références de la registry gérée, statut d'utilisation, rétention |
| `POST` | `/registry/cleanup/preview` | Simulation de suppression et protection des digests |
| `POST` | `/registry/cleanup` | Suppression contrôlée après confirmation/admin |

Les routes mutantes coûteuses exigent autorisation, validation forte, quotas, idempotence et journal d'audit. Les endpoints d'authentification/secret restent ceux de l'existant. Un jeton `read` ne fait aucune mutation ; les opérations administratives sensibles (registry, secrets, purge) restent réservées à une session administrateur selon les conventions actuelles.

Exemple de création **non contractuel** :

```json
{
  "sourceDigest": "sha256:<digest-source>",
  "platform": "linux/amd64",
  "policy": "os_safe",
  "hostId": "<host-id>",
  "publish": false
}
```

Ne pas introduire un `POST /exec` générique et ne jamais permettre la soumission d'une commande Copa arbitraire depuis l'API.

## 10. Interface utilisateur

### 10.1 Page Images

- Badge ou action `Correctif disponible` seulement si une **méthode de patch compatible** existe ; distinguer simplement `fix Trivy connu` et `patch réalisable`.
- Bouton `Préparer un correctif` avec résumé des paquets, versions, risques, hôte et estimation d'espace **mesurée ou explicitement inconnue**.
- Vue d'opération avec étapes (`en attente`, `préparation`, `construction`, `scan`, `validation`, `publication`) et logs expurgés.
- Comparaison avant/après avec CVE corrigées, restantes, apparues, acceptées et non prises en charge.
- Historique par image avec référence/digest et date, lien vers les stacks utilisatrices.

### 10.2 Onglet « Sécurité et versions » de stack

- Afficher la disponibilité d'un patch sur chaque service, son origine, sa plateforme et ses risques.
- `Utiliser l'image corrigée` crée une **révision brouillon/non déployée**, pas une mutation immédiate du service.
- Conserver accès aux actions déjà présentes `Comparer une autre version`, `Image personnalisée` et aux politiques de suivi d'images.
- Ajouter la distinction `officielle` / `personnalisée` / `patchée` aux cartes d'images et montrer le digest de base.

### 10.3 Paramètres et registry

- Paramètres → `Remédiation` : politiques, moteur, quotas, publication et conservation.
- Paramètres → `Registres` : `interne` (si activé) / `externe` avec test d'accès et diagnostic CA/TLS pour **chaque agent**.
- Vue Registry : volume logique et physique si disponible, images et tags, états de protection, utilisation, aperçu de nettoyage, alertes indisponibilité/espace.
- Prévoir écrans de refus compréhensibles : image EOL, moteur incompatible, architecture non prise en charge, agent obsolète, manque d'espace, registre inaccessible, nouvelles CVE, tests insuffisants.

S'appuyer sur Vue 3/Tailwind et composants de l'interface existante, thème clair/sombre, chargements et rafraîchissements. Ne pas réécrire la navigation principale sans nécessité.

## 11. Autorisations, audit et sécurité

| Rôle existant | Droits proposés |
| --- | --- |
| Lecteur | Lire l'éligibilité, les rapports et les artefacts non sensibles |
| Opérateur | Préparer un patch, publier une image validée, proposer une révision sur stack gérée, déployer via les permissions existantes |
| Administrateur | Configurer le registre, secrets/politiques, supprimer des artefacts, gérer le nettoyage et les exceptions |

Actions à auditer : création/annulation/reprise de patch, publication, proposition de révision, approbation/exception de risque, suppression d'image, modification d'une politique ou du registre. Traces : auteur, horodatage, source/destination par digest, résultat, sans mot de passe ni token. Envisager une confirmation renforcée pour les suppressions massives et pour toute modification globale de registry.

**Ne pas abaisser** les garanties existantes : cookies HttpOnly et protection Origin/CSRF, 2FA/WebAuthn pour les actions qui l'exigent, permissions de l'agent, auto-protection, pas de secrets dans les logs. Les exceptions TLS actuelles concernent les vérifications de registre et Git mais **pas Docker/BuildKit** ; ne pas les étendre silencieusement. Ne pas monter le socket Docker dans la registry ou le service de scan Trivy.

Les images et manifestes OCI, rapports et labels sont des **entrées non fiables** : valider tailles, formats, chemins, digests, plateformes et URLs ; éviter SSRF et confusion de registres ; ne pas suivre aveuglément les redirections transportant des credentials. Prévoir limites anti-DoS sur les artefacts et traitements.

## 12. Sauvegarde Git, restauration et cohérence

- Sauvegarder dans Git les paramètres non sensibles et les références d'images des stacks existantes via les mécanismes actuels, avec secrets chiffrés quand c'est déjà prévu.
- **Ne pas sauvegarder dans Git** les layers OCI, blobs de registry, cache BuildKit, rapports exhaustifs à forte volumétrie, credentials en clair, clés de publication ou volume PostgreSQL.
- Lors d'une restauration, une référence de digest patché peut être restaurée **sans que l'artefact OCI soit présent**. Afficher cet état explicitement ; empêcher son déploiement tant que l'image n'est pas disponible.
- Documenter la sauvegarde et la restauration séparées de `registry-data` (et si nécessaire du catalogue PostgreSQL) ; tester le cas de la console restaurée mais registry vide.
- Prévoir réconciliation entre registre, catalogue des artefacts et digests de déploiement (inexistants, orphelins, non publiés, publiés mais non indexés).

## 13. Observabilité et exploitation

Métriques/counters suggérés : patchs lancés/réussis/partiels/échoués, durée, nombre de CVE corrigées, erreurs BuildKit, saturation du runner, cache disque, état de la registry, taux de push/pull et espace disponible. Alertes : build bloqué, correction périmée, registre inaccessible, quota franchi, catalogue orphelin, scan après patch non réalisable.

Ajouter au guide `docs/exploitation.md` : installation de la registry facultative, HTTPS/auth, CA des démons distants, accès réseau inter-hôtes, migration et sauvegarde des données OCI, purge/GC, installation et limites de Copa/BuildKit, dépannage de TLS et manque de place. Décrire le comportement quand la registry est hors ligne (pas de pull nouveau) et lorsqu'un agent perd sa connexion en cours de patch.

Variables environnementales proposées (noms à confirmer, et non préexistantes) :

```dotenv
# Registre intégré facultatif — pas d'ouverture HTTP directe en production
REMEDIATION_REGISTRY_ENABLED=false
REMEDIATION_REGISTRY_URL=
# Le stockage est celui du volume registry-data, pas un chemin arbitraire d'agent
REMEDIATION_MAX_PARALLEL_BUILDS=1
REMEDIATION_MAX_IMAGE_GB=10
REMEDIATION_BUILD_TIMEOUT_SEC=1800
```

Ne pas dupliquer les paramètres déjà gérés en DB ou par le module de registres. Limiter les variables d'environnement aux paramètres de déploiement réellement nécessaires.

## 14. Critères d'acceptation vérifiables

**AC-R01 — Éligibilité.** Pour une image Alpine vulnérable et compatible, le détail explique les corrections OS possibles ; pour une dépendance npm uniquement, l'interface indique clairement que l'auto-patch applicatif est hors R1.

**AC-R02 — Non-mutation.** Le digest de l'image source et les conteneurs en marche ne changent pas à la préparation du patch ; aucune stack n'est redéployée.

**AC-R03 — Correction réelle.** Une image vulnérable d'essai est corrigée par le moteur, rescannée et le bilan confirme au moins une CVE résolue sans nouvelle vulnérabilité élevée/critique selon la politique.

**AC-R04 — Échec honnête.** Un correctif non disponible, un changement incompatible ou un résultat de scan impossible est signalé comme échec/partiel/non éligible ; jamais comme « corrigé ».

**AC-R05 — Identité.** Le job reste attaché au digest source et à la plateforme : un tag republié pendant l'opération ne peut pas détourner la correction.

**AC-R06 — Publication.** L'image patchée est publiée sur une registry TLS/auth configurée ; le digest relu correspond au contenu validé ; collision de tag refusée.

**AC-R07 — Révision.** La proposition de mise à jour modifie uniquement la référence d'image dans une nouvelle révision de stack gérée ; `expectedRevision` provoque un `409` en cas de concurrence.

**AC-R08 — Déploiement contrôlé.** Aucun déploiement sans action explicite ; les protections de stack console/agent restent effectives ; un service observé ne peut être redéployé.

**AC-R09 — Multi-hôtes.** Deux hôtes peuvent tirer le même digest depuis l'URL canonique TLS ; une CA privée est testée côté daemon Docker de chaque hôte.

**AC-R10 — Retour arrière.** L'ancienne révision est déployable tant que son image est disponible ; la purge protège les digests actifs et ceux retenus pour retour arrière.

**AC-R11 — Résilience.** Coupure agent, redémarrage console, push interrompu et manque de disque conduisent à un état explicite sans double exécution aveugle ; reprise/réconciliation testées.

**AC-R12 — Sécurité.** Un lecteur ne peut pas patcher, un jeton `read` ne peut pas écrire, l'accès registry n'expose pas de secret, les logs sont expurgés et le runner ne confère pas au service Trivy l'accès Docker.

**AC-R13 — Restauration.** Sauvegarde Git puis restauration sans volume OCI : la configuration revient, les références manquantes sont détectées et non déployables.

**AC-R14 — Contrats.** `npm run lint`, `npm run typecheck`, `npm run build`, les tests unitaires/intégration et le contrôle de cohérence de `docs/openapi.json` réussissent ; documentation et exemples sont mis à jour.

### 14.1 Matrice de tests minimale

| Scénario | Niveau |
| --- | --- |
| Parsing d'un rapport Trivy OS et différenciation OS/npm | Unitaire |
| Comparaison CVE avant/après, nouvel avis et doublons | Unitaire |
| Politique et éligibilité avec Alpine, Debian, EOL, architecture non supportée | Unitaire + intégration |
| Patch réel d'une image de test + scan résultat | Docker intégration Linux |
| Publication sur registry locale avec TLS/auth | Docker intégration Linux |
| Validation des digests et protection d'un tag existant | Intégration |
| Coupure agent / restart console / reprise contrôlée | Intégration |
| Test RBAC, restrictions protocole agent, idempotence | API + intégration |
| Prévisualisation révision, conflit 409, Compose préservé | API + intégration |
| Parcours UI : patch → rapport → publier → proposer révision | E2E navigateur |
| Nettoyage sans supprimer les images déployées | Intégration |

Les tests réels doivent utiliser des images volontairement vulnérables et **isolées**, sans les exposer à Internet. Ne pas dépendre d'une CVE particulière qui peut disparaître de la base ou changer de classification : prévoir fixtures Trivy figées pour les tests unitaires et scénarios d'intégration révisables.

## 15. Plan de livraison conseillé

### Lot R0 — Spike technique et cadrage (bloquant)

1. Inspecter le code actuel du scan Trivy, des jobs, des révisions, du module registry, du protocole agent et de l'UI ; produire une carte des composants et un ADR complémentaire.
2. Tester Copa/BuildKit sur des images Alpine et Debian réelles, une image locale et une image disponible en registry ; mesurer mémoire, disque, compatibilité et durée.
3. Tester une registry Distribution locale + HTTPS/auth avec un agent distant et un digest immuable.
4. Valider le modèle d'artefacts, leur taille, le format de rapport compatible Copa et les risques du runner.

**Condition de sortie :** au moins un parcours end-to-end `image source → patch → scan → push → pull` reproductible, ou reconsidérer le moteur avant d'implémenter l'API.

### Lot R1.1 — Métier/API/agent

- Modèle et migrations ; politiques ; préparation et exécution ; audit et observabilité ; tests d'intégration ; API/OpenAPI ; gestion des échecs.

### Lot R1.2 — Registry

- Compose facultatif, URL TLS/auth, registre configuré en console, push/pull, tests multi-hôtes, sauvegarde, nettoyage prudent.

### Lot R1.3 — UI et stacks

- Parcours Images + Sécurité et versions ; comparaison ; historique ; publication ; proposition de révision ; tests E2E ; documentation.

### Lot R2 — Automatisation contrôlée

- Préparation planifiée, multi-arch, validation applicative opt-in, notifications, rétention enrichie, signature/provenance.

## 16. Décisions restant ouvertes avant implémentation

1. Registry interne : activation **par profil** au déploiement initial ou activée par défaut lors d'une nouvelle installation ? Ne jamais ouvrir de port non protégé automatiquement.
2. Qui fournit le reverse proxy TLS/auth de la registry : proxy existant de l'utilisateur ou composant embarqué dédié ? La registry doit être joignable par tous les **démons** Docker, pas seulement par l'agent.
3. Mode exact d'intégration Copa/BuildKit : conteneur de travail, driver BuildKit, stratégie d'import des images locales, nettoyage des builders.
4. Les images corrigées sont-elles publiées **après approbation** ou d'abord en namespace de staging privé ? Le MVP recommande approbation.
5. Politique de rétention par défaut, protection des révisions historiques et mode GC sûr.
6. Règle de verdict : scan seul ou tests de santé complémentaires obligatoires selon application ? Le MVP utilise le scan et des contrôles structurels, et affiche les limites de validation.

Ces décisions doivent être tranchées par un ADR ou une configuration explicite ; **ne pas improviser de mécanisme potentiellement dangereux au moment du développement**.

---

## 17. Consignes à l'agent de développement

- Commencer par lire le dépôt actuel et confronter ce document à la réalité du code. Les fichiers du dépôt changent ; ne pas suivre des noms de fonctions, schémas ou endpoints supposés.
- Travailler par lots petits et testables, avec migrations réversibles et tests de non-régression.
- Réutiliser les modules existants : scans, registres, opérations, révisions, audit, RBAC, transports et interface.
- Ne jamais désactiver les protections TLS, agent, secrets, nettoyages, back-up ou auto-protection pour faire passer un test.
- La correction réussie d'une CVE n'est pas la preuve que l'application fonctionne ; afficher clairement la distinction entre **sécurité de l'image** et **validation fonctionnelle**.
- Garder le produit utilisable sans registry interne et sans Copa : la surveillance Trivy actuelle doit continuer de fonctionner.
- Mettre à jour README, guide d'exploitation, backlog, OpenAPI, tests et éventuellement l'ADR après la livraison.
