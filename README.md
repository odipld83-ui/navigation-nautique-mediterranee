# DSC Nav — Navigation nautique

Application web progressive (PWA), adaptée au tactile et à la zone Méditerranée Espagne–Italie. Le dépôt est publié automatiquement sur GitHub Pages à chaque mise à jour de `main`.

## Fonctions

- Positionnement haute et basse précision; le téléphone peut utiliser GPS, Wi-Fi ou réseau cellulaire selon disponibilité, et l’application retient la mesure la plus précise.
- Vitesse/cap, estimation de dérive sur les 30 dernières secondes et position simulée par toucher sur la carte.
- Points de route créés au toucher, éditables par déplacement ou par coordonnées en degrés décimaux, degrés/minutes ou degrés/minutes/secondes.
- Bouton rouge « Marquer » pour enregistrer un point nommé avec la date et l’heure de l’appui. En simulation, il utilise la position simulée et la nomme explicitement « Position simulée » ; sinon il demande une nouvelle position réelle avec indication de la précision estimée. La géolocalisation peut utiliser différentes sources selon l’appareil; le GPS et sa précision ne sont pas garantis.
- La carte est en déplacement libre par défaut. Le bouton « Point » arme la création d’un point unique, puis revient automatiquement au déplacement.
- Les boutons d’outils sur la carte sont sur une seule ligne; faites défiler cette ligne horizontalement pour voir les autres outils sur petit écran.
- Mesure azimut/distance interactive : choisir une origine, appuyer-glisser l’extrémité avec le cap et la distance visibles, puis créer un point et activer son guidage boussole.
- Couche AIS expérimentale facultative via le flux anonyme [Open Waters AIS](https://openwaters.io/ais/), pour usage personnel. Elle transmet la zone de carte affichée au fournisseur et représente les positions des récepteurs bénévoles par des triangles bleus. Touchez un triangle pour voir le MMSI, l'heure du signalement et le nom du bateau si son message AIS a été reçu. Données de la base des récepteurs bénévoles Open Waters sous [ODbL 1.0](https://opendatacommons.org/licenses/odbl/1-0/). La couche nécessite Internet, limite la zone et retire les positions après 10 minutes ; pendant une actualisation de la zone, les dernières positions sont conservées jusqu'à expiration. Le flux peut manquer des messages, la couverture est partielle et l’heure peut être retardée. Une absence de symbole ne signifie pas une absence de bateau. Ne pas utiliser pour éviter les collisions ; maintenir la veille et les instruments officiels.
- Comptes par pseudo et mot de passe, sans vérification e-mail/téléphone; la connexion reste mémorisée jusqu’à la déconnexion. Les sessions privées sont créées à la première connexion, puis retrouvées aux ouvertures suivantes.
- Rails créés sur la carte ou depuis un point enregistré avec un cap vrai et une longueur en milles nautiques ou mètres, déplaçables par leurs extrémités et modifiables par coordonnées GPS, cap ou longueur. L'origine du rail est une copie des coordonnées du point et ne suit pas ses déplacements.
- Zones roses créées en posant au moins trois sommets, modifiables par déplacement ou coordonnées, masquables individuellement et conservées dans la session et les exports JSON. Les anciens exports restent importables.
- Chaque point (dans « Mes données ») et chaque rail (dans « Navigation ») peut être masqué ou affiché sur la carte sans être supprimé. Ce choix est enregistré avec la session et exporté; masquer un point n'arrête pas son guidage.
- Catalogue local de 1 374 repères d’épaves autour de la Méditerranée : dans « Mes données », recherchez un nom ou cochez l’affichage et zoomez au niveau 9 pour voir les points violets. Les épaves sont masquées par défaut et le choix d’affichage est conservé. Touchez-en une pour voir sa source, la situer ou l’ajouter à vos points.
- Écran de guidage plein écran avec boussole orientée par le téléphone, cap, distance dans les deux unités, vitesse GPS et écart latéral à la route.
- Un toucher sur un point, un sommet de zone ou une extrémité de rail ouvre ses coordonnées et permet de le rejoindre. La destination suit les modifications de la zone ou du rail, sans créer de point distinct. Les deux extrémités d'une mesure d'azimut peuvent aussi être rejointes : leurs coordonnées sont copiées au lancement du guidage.
- Barre d’informations inférieure repliable pour agrandir la carte à l’écran.
- Bouton « Agrandir carte » pour masquer le panneau, puis « Afficher panneau » pour le retrouver.
- Onglet « Tuto » intégré, accessible hors ligne, expliquant les fonctions et leurs limites.
- Sur téléphone, seuls les onglets restent visibles en bas. Le bouton « Agrandir / Réduire » ouvre un grand panneau défilant ou le replie; toucher un onglet l’ouvre également.
- Interrogation de la couche bathymétrique EMODnet, enregistrement local IndexedDB des points, routes et traces GPS, import et export JSON.
- Zoom tactile par pincement à deux doigts et affichage automatique des estimations bathymétriques EMODnet en mètres sous LAT à partir du zoom 5.
- Coquille de l’application mise en cache pour une utilisation hors ligne après le premier chargement.

## Cartographie et limites

Les fonds sont chargés en ligne à la demande : OpenStreetMap (contexte), OpenSeaMap (aides à la navigation) et [EMODnet](https://github.com/EMODnet/Web-Service-Documentation) (relief et contours). À partir du zoom 5, l’application interroge des cellules du modèle et affiche des estimations en mètres sous le niveau LAT, pas des sondes ponctuelles ni la profondeur actuelle. Leur résolution est d’environ 125 m et elles ne tiennent pas compte de la marée, des obstacles ni du tirant d’eau. L’absence de valeur ne signifie pas que l’eau est profonde. La couverture et la disponibilité dépendent du fournisseur. Les tuiles ne sont pas pré-téléchargées et leur disponibilité hors ligne n’est pas garantie. Les cartes marines officielles et les instruments homologués restent indispensables à la navigation.

Les données utilisateur sont enregistrées dans la base IndexedDB du navigateur sur l’appareil. Après une première ouverture en ligne et l’installation complète du cache, l’application et ses données locales peuvent être rouvertes sans connexion; le GPS dépend du téléphone, de son autorisation et de la réception des satellites. Les cartes et profondeurs ne sont pas garanties hors ligne. Exportez régulièrement un fichier JSON pour en conserver une copie. L’application nécessite HTTPS pour le GPS, l’installation PWA et le service worker.

## Catalogue d’épaves

L’extrait [`wrecks-mediterranean.json`](wrecks-mediterranean.json) provient de la [version ouverte du catalogue Submersion du 13 décembre 2026](https://github.com/submersion-app/site-catalogue/releases/tag/2026.12.13.2), sous [ODbL 1.0](https://opendatacommons.org/licenses/odbl/1-0/). Il contient des données © contributeurs OpenStreetMap, des informations du secteur public du UK Hydrographic Office sous Open Government Licence v3.0, et des données Wikidata. Les mentions et sources sont conservées dans le fichier, ainsi que le lien d’origine de chaque entrée.

L’extrait distinct [`wrecks-shom-mediterranean.json`](wrecks-shom-mediterranean.json) contient 628 positions du [SHOM, « Épaves et obstructions »](https://diffusion.shom.fr/donnees/epaves.html), sous [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/). Il est dérivé d’une [copie du fichier WRECKS diffusée le 4 novembre 2026](https://github.com/jean-ely-gendrau/epaves-carte/blob/90c827f50f7eb38a27462ff62a4087056979eecb/data/WRECKS_DIFF.csv) : sélection géographique approximative, conversion JSON et réduction des champs; les noms du Donator et du Grec ont été enrichis et un avertissement a été ajouté pour le Donator. Les fichiers sources restent séparés et conservent leurs licences respectives. Le brassiage SHOM est la hauteur d’eau au-dessus du point haut de l’épave, pas la profondeur du fond. Les deux fiches du Grec sont des repères distincts du SHOM. Pour le Donator, la position SHOM diffère de plusieurs centaines de mètres d’une position publiée par ailleurs.

La sélection géographique est approximative et peut inclure des sites voisins; elle n’est ni exhaustive ni nécessairement à jour. Plusieurs entrées peuvent désigner une même épave, un lieu de naufrage ou un mouillage plutôt que l’épave elle-même. La profondeur manque souvent, notamment pour les grandes profondeurs. Les coordonnées ne sont pas certifiées et ne doivent pas être utilisées pour naviguer ni plonger sans vérification indépendante; respectez les réglementations locales et la protection des sites.

## Activer les comptes privés

Les comptes en ligne nécessitent un projet Supabase. Dans son SQL Editor, exécutez [`supabase/schema.sql`](supabase/schema.sql) pour créer la table des sessions et ses politiques RLS : chaque ligne est limitée à l’identifiant du compte authentifié. L’application transforme le pseudo en adresse interne non distribuable (`@users.cap-mediterranee.invalid`) pour utiliser l’authentification Supabase, sans demander ni vérifier d’adresse e-mail ou de numéro. Dans **Authentication → Providers → Email**, désactivez **Confirm email** pour que la création ouvre la session immédiatement. Les pseudos sont uniques et limités aux lettres minuscules, chiffres, tirets et soulignements. Sans e-mail ou téléphone, la récupération du compte ou du mot de passe est impossible : l’utilisateur doit conserver son pseudo et son mot de passe.

Dans les paramètres du dépôt GitHub, ajoutez les variables d’Actions `SUPABASE_URL` et `SUPABASE_ANON_KEY` depuis les paramètres API du projet Supabase (clé publique `anon` / publishable uniquement; jamais la clé `service_role`). Relancez ensuite le workflow Pages. Tant que ces variables ne sont pas définies, l’application utilise des sessions locales propres à cet appareil et indique que la connexion en ligne n’est pas configurée. Après une connexion réussie, l’application restaure automatiquement la session lors des ouvertures ultérieures; l’utilisateur n’a à se reconnecter qu’après une déconnexion ou l’expiration/révocation des identifiants.

Après une première connexion au compte et le chargement de la session sur l’appareil, les modifications des points, rails, zones et traces sont conservées localement hors ligne. À la réouverture ou au retour du réseau lorsque l’application est ouverte, elles sont fusionnées avec la session distante. La synchronisation compare les versions et conserve une copie nommée « conflit local » si un même élément a été modifié différemment sur deux appareils. En cas de conflit entre modification et suppression, l’élément modifié est conservé et le conflit est signalé. Vérifiez le message « synchronisée » dans Mes données et les conflits signalés. Les modifications restent sur l’appareil si le réseau ou la connexion au compte est indisponible. Gardez les deux appareils à jour, et exportez régulièrement vos données.

## Première publication sur GitHub Pages

Une activation initiale est nécessaire : l’installation GitHub utilisée pour créer le dépôt ne dispose pas du droit d’activer Pages. Dans **Settings → Pages** du dépôt, sélectionnez **GitHub Actions** comme source de publication. Ensuite, relancez le workflow **Publier sur GitHub Pages** dans l’onglet **Actions**. Les mises à jour de `main` seront publiées automatiquement.

L’adresse du site est :

`https://odipld83-ui.github.io/navigation-nautique-mediterranee/`
