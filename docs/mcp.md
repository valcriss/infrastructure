# MCP Infrastructure · contrat en cours

Le module Fastify reste désactivé si `MCP_CONFIG` est vide. En développement, fournir une chaîne JSON sur une seule ligne suivant ce modèle. Remplacer les identifiants par les valeurs de l'environnement de test. Chaque association est explicite et limitée à un client OAuth.

```json
{
  "origin": "https://infra.example.org",
  "issuer": "https://auth.example.org/application/o/infra/",
  "jwks": "https://auth.example.org/application/o/infra/jwks/",
  "grants": [{
    "client": "client-test",
    "subject": "sujet-stable",
    "user": "aaaabbbb-cccc-4ddd-8eee-000000000001",
    "hosts": ["aaaabbbb-cccc-4ddd-8eee-000000000002"],
    "stacks": ["aaaabbbb-cccc-4ddd-8eee-000000000003"],
    "create": false,
    "updates": false
  }]
}
```

Utiliser le JWKS HTTPS publié par l'émetteur de confiance. Vérifier les jetons d'accès JWT RS256 ou ES256 sur une instance de recette. Le contrat local exige `iss`, `sub`, `exp`, `iat` de moins d'une heure, `aud` contenant l'URL exacte du MCP, `client_id` ou `azp`, et `scope` séparé par des espaces. Vérifier les claims réels d'Authentik avant activation, en particulier la destination et la distinction entre jeton d'accès et jeton d'identité. Le jeton de Studio ne convient pas. La désactivation du compte local s'applique à la requête suivante. La révocation distante immédiate reste à traiter.

Les listes d'UUID limitent l'accès. Une liste vide refuse tout. La valeur JSON `"*"` ouvre toutes les ressources du niveau concerné. La création requiert `create: true`, `stacks: "*"` et un hôte autorisé. La configuration est relue au démarrage.

## Inventaire et matrice des droits

| Outil ou lot | Fonction existante | Accès minimal prévu | Contrôle de recette |
|---|---|---|---|
| list_hosts | hosts, projection sans identifiants secrets | lecteur, infra:read | hôte masqué |
| list_stacks, list_updates | listApplications | lecteur, infra:read | filtrage, pagination, aucun Compose |
| create_stack | createStack | opérateur, infra:read et infra:create | révision 1 sans déploiement, doublon refusé |
| get_host, get_health, get_logs, get_metrics, list_alerts, get_stack_config, list_revisions, get_revision, list_projects | diagnostics, lifecycle | lecteur, infra:read | secrets masqués, logs bornés (200 lignes), agent hors ligne distingué |
| preview_change, apply_change, abandon_revision, restore_revision | stack-routes, révisions | opérateur, infra:updates et updates: true | plan lié à l'acteur, la stack, la révision et au condensat, 15 min, Compose contrôlé |
| deploy_stack, start_stack, stop_stack, restart_stack | operations | opérateur, infra:updates et updates: true | idempotencyKey obligatoire, suivi get_operation |
| preview_stack_creation, confirm_stack_creation | createStack | opérateur, infra:create et create: true, toutes stacks | adoption explicite, aucun déploiement |
| get_removal_plan | removal-routes | opérateur, infra:updates | plan en lecture seule, suppression réservée au Web |
| À faire · suppression | removal-routes | administrateur, infra:destroy | plan validé hors MCP, rejeu refusé |
| list_operations | OperationsService | lecteur, infra:read | statut sans journaux |
| get_available_versions, compare_versions | ImageWatcher, CandidateScans, ScanService | lecteur, infra:read | vérification datée, synthèse Trivy |
| preview_update | previewUpdates | lecteur, infra:read | bloquer tout le plan si un service pose problème |
| check_updates, scan_candidate | ImageWatcher, CandidateScans | opérateur, infra:read et infra:updates | contrôle asynchrone, aucune mise en production |
| set_version_rule, set_ignored_tag | ImageWatcher | opérateur, infra:updates | changer la sélection de tags sans modifier le mode de la stack |
| simulate_updates, cancel_update_simulation | UpdateSimulations | opérateur, infra:updates | vérifier toutes les cibles, annulation par le demandeur |
| get_update_history | UpdateSimulations | lecteur, infra:read | rapports par application autorisée, filtre facultatif par campagne |
| get_update_campaign | UpdateSimulations | lecteur, infra:read | rapport consolidé d'une campagne, limité aux applications visibles, sans référence de sauvegarde |
| list_update_exceptions | listExceptions | lecteur, infra:read | exceptions et pauses actives filtrées par hôte et application, sans motif |
| get_update_policy, set_update_policy | readPolicy, savePolicy | lecture puis opérateur et infra:updates pour modifier | exception par application, aucune exception par service |
| À faire · remédiation | remediation-routes | opérateur ou administrateur selon action, infra:updates | contrôle par application |

Les outils avec le scope `infra:updates` nécessitent aussi `updates: true`. Tous les appels nécessitent `infra:read`. Les contrôles asynchrones se suivent via get_available_versions et compare_versions. Le résultat de preview_update est une simulation immédiate. Pour conserver un rapport, utiliser simulate_updates.

## Politique d'application

L'API REST expose GET et PUT sur `/api/v1/settings/automation` et `/api/v1/stacks/{id}/automation`. Le PUT Web nécessite une session administrateur pour le parc, opérateur pour une application. Il remplace simultanément le mode et la pause. Valeurs admises par ordre croissant d'autonomie : manual, assisted, semi, automatic. Une exception locale ne peut dépasser le plafond global.

- `{"mode":null,"pause":null}` rétablit l'héritage local et retire la pause locale.
- `{"mode":"manual","pause":{"reason":"Maintenance","until":null}}` suspend sans échéance et conserve le mode manuel pour la reprise. Une échéance UTC ISO 8601 est également possible.
- Les motifs sont sauvegardés dans Git en clair. Ne jamais y inscrire de secret. À la restauration sur une console contenant déjà des applications, le mode global de destination reste prioritaire. Les anciennes sauvegardes sans paramètres d'automatisation restent lisibles.

La sélection des tags reste configurable par service. Le réglage global initial est automatique. Seules les simulations sont planifiables. Le déploiement via MCP exige un plan validé puis `deploy_stack` (voir « Consultation et cycle de vie »).

## Parcours de simulation

1. Utiliser check_updates et get_available_versions. Le dernier contrôle doit dater de moins de 6 h. Les dates OCI indiquent la création de l’image, sans garantie sur sa publication. Le seuil initial est de 48 h.
2. Demander scan_candidate avec stackId, service et tag. Le registre fournit le manifeste de plateforme exact, y compris si le tag est inchangé. Le cache de comparaison distingue les manifestes. Le scan historique d’un simple tag reste consultable et ne valide pas une nouvelle préparation.
3. Comparer les résultats via compare_versions. Les scans et leurs bases Trivy doivent dater de moins de 24 h. Les résultats tronqués, les plateformes différentes et les bases divergentes empêchent une comparaison complète. Les listes de CVE sont limitées à 25 exemples par catégorie avec total.
4. Appeler simulate_updates avec stackIds (1 à 50 applications, dans l’ordre) et stopOnBlock (vrai par défaut). Utiliser get_update_history avec stackId et campaign pour suivre chaque résultat. cancel_update_simulation annule les tâches en attente du demandeur. Aucun conteneur n’est modifié par la simulation.
5. Dans « Sécurité et versions », lancer une simulation ou consulter les cinq dernières. Scanner un manifeste manquant puis relancer la simulation. Une session Web opérateur peut préparer la dernière proposition valide pendant 15 minutes. Le serveur recalcule le rapport, exige une configuration Git synchronisée et crée une révision unique avec les références tag@digest. Un changement de contenu invalide la proposition. Les références ainsi épinglées exigent ensuite une intervention explicite pour changer de version.

Une révision préparée peut faire l’objet d’un [déploiement supervisé](exploitation.md#déploiement-supervisé-dune-mise-à-jour) après confirmation administrateur. La sauvegarde Git ne couvre pas les volumes. Le rapport initial indique que les sauvegardes de données restent à vérifier et que le retour automatique est désactivé.

La migration 036 conserve la progression du déploiement et du retour. Les POST Web `/api/v1/stacks/{id}/simulations/{plan}/launch` et `/restore` sur le même préfixe exigent une session administrateur. Ils ne sont pas exposés comme outils MCP. L’outil get_update_history renvoie l’état de supervision, les révisions, les identifiants des opérations et le motif éventuel, sans la référence de sauvegarde.

## Planification facultative

La migration 034 ajoute le digest aux candidats. La migration 035 crée la file PostgreSQL et l’historique des simulations. Le worker traite une application à la fois avec un verrou PostgreSQL, toutes les 15 secondes. Les tâches en attente survivent au redémarrage.

Définir `UPDATE_SIMULATION_TIMEZONE=Europe/Paris` pour ouvrir la fenêtre quotidienne, par défaut de 3 h inclus à 5 h exclues. `UPDATE_WINDOW_START_HOUR` et `UPDATE_WINDOW_END_HOUR` (0 à 23, différents, la fenêtre peut franchir minuit) la modifient. `UPDATE_PUBLICATION_DELAY_HOURS` (48 par défaut) fixe l’âge minimal d’une image cible. Une valeur vide désactive les nouvelles campagnes quotidiennes. Les simulations demandées manuellement restent disponibles. Les campagnes quotidiennes vérifient les registres et lisent les scans existants. Elles excluent le mode manuel, les projets de la console, les applications non déployées et les stacks entretenues par la console. Une pause empêche le traitement de la cible. Aucun déclenchement de scan ou de déploiement automatique n’est activé.

## Campagne réelle supervisée

`POST /api/v1/updates/campaigns` (session administrateur, jamais le MCP ni le planificateur) reçoit `stackIds`, `stopOnBlock`, `delaySeconds` (0 à 86 400) et une attestation de sauvegarde et de restauration de moins de 24 h. La migration 037 les conserve. Une seule application avance à la fois : simulation, préparation de la révision, déploiement supervisé, puis attente du délai après un succès stable. Le premier échec ou retour arrière annule les applications restantes (`deployment_failed`). Un blocage les annule aussi si `stopOnBlock` est vrai. Les changements autres que patch ou digest sont bloqués (`restore_unverified`) si l’attestation expire avant leur tour. `GET /api/v1/updates/campaigns/{campaign}` ou `get_update_campaign` donne le rapport consolidé. Le nettoyage d’un hôte est refusé tant qu’un déploiement supervisé est en cours ou en attente de décision, afin de conserver les images de retour. Avant l’exécution, la campagne demande les scans manquants (courant et candidat) et attend jusqu’à 45 min (migration 038, reprise toutes les 30 s) ; elle pousse la révision préparée dans Git avant le lancement. Après un échec, la console tente un seul retour automatique vers la révision source avec l’attestation de la campagne, puis suspend l’application (pause locale) et notifie. Une application en échec ou restaurée depuis moins de 24 h est bloquée (`recent_failure`).

## Recette

Sur PostgreSQL **jetable** uniquement, définir TEST_DATABASE_URL, compiler @infra/shared puis exécuter `npm test -w @infra/console -- src/mcp`. Le test crée un utilisateur, deux hôtes et une application à deux services avec des clés locales éphémères. Aucun agent Docker ne reçoit d'ordre.

Sur monserveur, Traefik et console partagent admin_edge. Studio route /mcp et les deux chemins de découverte vers son propre conteneur. Pour Infrastructure, conserver le routeur Web protégé et ajouter uniquement ces trois chemins exacts vers le service infra sur console:8080. Ne publier cette règle qu'après configuration et validation locale. La connexion réelle Claude et ChatGPT reste à vérifier.

Extrait à fusionner dans les routeurs dynamiques de recette après adaptation du domaine. Le service existant doit déjà pointer vers la console avec MCP activé.

```yaml
http:
  routers:
    infra-mcp:
      entryPoints: [websecure]
      priority: 110
      rule: 'Host(`infra.asterie.eu`) && (Path(`/mcp`) || Path(`/.well-known/oauth-protected-resource`) || Path(`/.well-known/oauth-protected-resource/mcp`))'
      service: infra
      tls:
        certResolver: myresolver
```

Valider la réponse JSON sur les deux URL publiques, puis le 401 avec défi Bearer sur /mcp sans session. Tester aussi le refus d'un jeton Studio, la protection de / et de /api/v1 et l'absence de redirection HTML sur /mcp. Pour revenir en arrière, retirer ce routeur avant de désactiver MCP_CONFIG. Les applications et les politiques sauvegardées restent en place.

## Bornes des outils

Chaque appel d'outil échoue après 20 s (`timeout`, réessayable) et refuse une réponse de plus de 200 000 caractères (`response_too_large`). Les erreurs sont structurées : `{"error":{"code","message","retryable"}}` avec `rate_limited`, `not_found`, `conflict`, `invalid_request`, `forbidden`, `unavailable`. Aucun message interne n'est transmis. Le compte lié est revalidé (actif, sans changement de mot de passe) à chaque appel : une désactivation coupe donc aussi les opérations déjà en file. `get_operation` (stackId, operationId) suit une opération asynchrone sans journal.

## Exposition réelle et Authentik (monserveur)

Traefik : le routeur `infra-mcp` (priorité 200, sans middleware Authentik, trois chemins exacts, service `infra`) est publié dans `dynamic.yml`, sauvegarde `dynamic.yml.pre-infra-mcp-20261221` ; retour arrière = retirer le bloc ou restaurer la copie. `/`, `/api/v1` et les autres hôtes restent protégés. Tant que la console de production n'embarque pas MCP (0.0.43), ces chemins ne répondent pas en MCP : MCP_CONFIG reste vide.

Authentik : application `infra-mcp` et fournisseur OAuth2 « Infra MCP », public, identifiant client `https://infra.asterie.eu/mcp` (l'audience du jeton est l'identifiant client), émetteur `https://auth.asterie.eu/application/o/infra-mcp/`, signature RS256 (même clé que Studio), consentement explicite, PKCE S256 pris en charge (Authentik annonce aussi `plain`, non désactivable par fournisseur), jeton d'accès 1 h, jeton de renouvellement 24 h, scopes `infra:read`, `infra:create`, `infra:updates` (mappings « Infra MCP - … »). URL de retour exactes : `https://claude.ai/api/mcp/auth_callback`, `https://claude.com/api/mcp/auth_callback`, `https://chatgpt.com/connector_platform_oauth_redirect` et, vues à la première connexion réelle, https://chatgpt.com/connector/oauth/1A5vvOOyIYv6 (URL propre au connecteur ChatGPT ; à ajouter de la même façon si le connecteur est recréé) et https://platform.openai.com/apps-manage/oauth, toutes en correspondance stricte. Types d'octroi : uthorization_code et efresh_token uniquement (une liste vide faisait échouer le flux avec « request is otherwise malformed »). Accès limité par liaison aux seuls comptes `akadmin` et `daniel`. Le flux de connexion Authentik demande l'OTP une seule fois ; le flux d'autorisation du fournisseur n'en ajoute pas. Retour arrière : supprimer l'application, le fournisseur et les trois mappings.

Activation (action humaine, non faite) : calculer pour chaque compte le sujet `sub` (hashed_user_id) et l'UUID du compte console, définir `MCP_CONFIG` hors dépôt (`origin`, `issuer`, `jwks`, `grants` avec `client` = `https://infra.asterie.eu/mcp`), redéployer la console avec accord, puis connecter Claude (Paramètres → Connecteurs → ajouter `https://infra.asterie.eu/mcp`) et ChatGPT (mode développeur → connecteur MCP, même URL, OAuth). Contrôler ensuite `aud`, `iss`, `azp`, `scope`, la rotation du JWKS et la révocation d'une session.


## Consultation et cycle de vie (Lots 04 et 05)

**Lecture** (`infra:read`) : `get_host` (agent, version, réseaux, informations Docker), `get_health` (diagnostic `agent_offline`, `no_data`, `application_failure` ou `healthy`), `get_logs` (200 lignes au plus, filtre `contains`, secrets masqués, `available:false` si l'agent est hors ligne), `get_metrics` (`1h`, `6h`, `24h`, `7d`), `list_alerts`, `get_stack_config` (variables sensibles sans valeur, fichiers listés, contrôle Compose), `list_revisions`, `get_revision` (`compareTo` pour la différence), `list_projects` (projets observés pouvant être adoptés). Tout texte renvoyé traverse le filtre `secrets.ts` : paires `clé=valeur` sensibles, Bearer, Basic, JWT, jetons de forges, identifiants dans les URL.

**Écriture** (`infra:updates` et `updates: true`, rôle opérateur) : `preview_change` (compose, variables, environment, image, healthcheck, traefik, network, file) renvoie un `planId` valable 15 minutes, lié à l'acteur, à la stack, à la révision attendue et au condensat, avec différence filtrée et contrôle Compose. Les outils de lecture masquent les secrets par `***`, valeur qui n’est pas du YAML valide : tout contenu contenant `***` (Compose, variables, environnement, fichier) est refusé avec le message « valeurs masquées » et n’est jamais écrit ; pour modifier une application sans toucher aux secrets, utiliser une modification ciblée. `network` (service, réseau déclaré, `set` et `unset` parmi `aliases`, `ipv4_address`, `ipv6_address`, `link_local_ips`, `mac_address`, `driver_opts`, `priority`, `gw_priority`, `interface_name`, ou `detach`) convertit la liste de réseaux du service en table et préserve le reste du Compose, par exemple `{"kind":"network","service":"traefik","network":"studio_edge","set":{"gw_priority":-1}}`. `apply_change` crée la révision sans déployer ; un rejeu renvoie `replayed`. `deploy_stack`, `start_stack`, `stop_stack`, `restart_stack` sont asynchrones et exigent une `idempotencyKey` (8 à 64 caractères, unique par propriétaire) ; suivre avec `get_operation`. `abandon_revision` refuse la révision en service, `restore_revision` annule un abandon. `get_removal_plan` est en lecture seule ; la suppression reste réservée au Web.

**Création** (`infra:create`, `create: true`, `stacks: "*"`) : `preview_stack_creation` puis `confirm_stack_creation`. `adopt: true` n'accepte qu'un projet observé sur l'hôte.

**Contrôle Compose** : sont refusés `privileged`, capacités dangereuses, `pid`/`ipc`/`uts`/`userns_mode`/`cgroup` hôte, `network_mode` hôte ou conteneur, `devices`, `build`, `security_opt` non confiné, montages liés ou chemins hôte, socket Docker, `driver_opts` de volume. Les avertissements couvrent secret en clair, port publié sur toutes les interfaces, réseau externe, exécution en root, Traefik sans middleware d'authentification. Erreur `compose_forbidden` avec la liste des violations.

**Aucune destruction depuis MCP.** Les messages d'erreur 400, 409 et 422 portent le motif métier (révision modifiée, clé d'idempotence déjà utilisée, agent hors ligne).

**Procédure de validation depuis Claude et ChatGPT** (compte de l'utilisateur) : 1) ajouter à la grant de daniel `create` et `updates` à `true` seulement si les outils d'écriture sont voulus, puis recréer la console ; 2) reconnecter le connecteur pour obtenir les scopes `infra:create` et `infra:updates` ; 3) demander la liste des outils (40 attendus) ; 4) lecture : `get_health` et `get_logs` sur une application ; 5) écriture sur une application de test : `preview_change` puis `apply_change`, `deploy_stack`, `get_operation` ; 6) vérifier qu'un Compose avec `privileged: true` est refusé et qu'un appel `deploy_stack` répété avec la même clé ne crée pas de seconde opération.

## Sécurité des images et remédiation (Lot 09)

**Lecture** (`infra:read`) : `get_scan_queue` (file globale Trivy : compteurs globaux, détail limité aux hôtes de la grant), `list_risk_acceptances` (risques acceptés, expiration, justification filtrée ; lecture seule), `get_stack_image_scans` (scans des images en service d'une stack), `get_remediation_eligibility`, `list_remediations`, `get_remediation` (provenance : digests source et corrigé, erreurs filtrées), `get_remediation_targets` (applications cibles limitées aux hôtes et stacks autorisés).

**Écriture** (`infra:updates`, `updates: true`, rôle opérateur, `stacks: "*"` car l'image corrigée est partagée) : `start_remediation` et `cancel_remediation`. `preview_remediation_revision` contrôle l'application cible (droits, stack non gérée, Compose) et renvoie un `planId` de 15 minutes lié à l'acteur, la stack, la révision et au condensat de l'image corrigée ; `apply_remediation_revision` crée la révision sans jamais déployer (`deployed:false`), puis le déploiement passe par `deploy_stack`. Le nouveau scan et la provenance restent visibles via `get_remediation`.

**Aucun outil** de création ou de révocation de risque accepté : ces décisions restent réservées aux administrateurs dans le Web.

**Prochain passage du planificateur** : `GET /api/v1/updates/schedule` (lecture) renvoie `enabled`, `timezone`, `window`, `publicationDelayHours`, `active` et `next` (prochaine ouverture de la fenêtre, ISO UTC, `null` si la fenêtre est ouverte ou le planificateur inactif). Il s'affiche dans Paramètres → Sécurité des images.

**Recette serveur** (stack jetable) : file de scans, scans réels Trivy, registre privé authentifié et refus d'une remédiation sur distribution en fin de vie vérifiés ; la remédiation complète exige le registre géré derrière Traefik avec un domaine public (non recettée).

## Écran « Paramètres → MCP & IA » et guide d'exploitation (Lot 10)

Écran réservé aux administrateurs (API `/api/v1/mcp/status`, `/api/v1/mcp/audit`, `/api/v1/mcp/grants/revoke|restore`) : activation, URL du connecteur à copier, URL de découverte, émetteur, périmètres, accès accordés (jamais le sujet complet, aucun secret), validations 24 h, audit `mcp.*`. La révocation de l'écran est locale (table `mcp_revocations`) : elle bloque immédiatement le client et le compte, sans toucher à Authentik ni à `MCP_CONFIG` ; « Rétablir » l'annule. Les droits, hôtes et stacks se modifient dans `MCP_CONFIG` ; les comptes autorisés, le MFA, la durée de session et les URL de retour dans Authentik.

**Claude** : Paramètres → Connecteurs → ajouter l'URL du connecteur, s'authentifier dans Authentik. **ChatGPT** : mode développeur → connecteur MCP, même URL, OAuth ; si Authentik refuse une URL de retour (`redirect_uri_no_match`), relever l'URL dans les événements Authentik et l'ajouter en correspondance stricte.

**Diagnostic** : `/mcp` sans jeton doit répondre 401 avec `WWW-Authenticate` ; la découverte OAuth 200 ; 403 = grant absente, compte inactif ou accès révoqué ; vérifier `iss`, `aud`, `client_id`, `sub`, `scope`. **Désactivation** : vider `MCP_CONFIG` et redémarrer la console (les routes disparaissent), ou révoquer un accès depuis l'écran. **Récupération** : restaurer `.env` depuis la sauvegarde, `docker compose up -d console`.
