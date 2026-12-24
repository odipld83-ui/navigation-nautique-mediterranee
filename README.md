# Cap Méditerranée — Navigation nautique

Application web progressive (PWA), adaptée au tactile et à la zone Méditerranée Espagne–Italie. Le dépôt est publié automatiquement sur GitHub Pages à chaque mise à jour de `main`.

## Fonctions

- Position GPS du téléphone, vitesse/cap, estimation de dérive sur les 30 dernières secondes et position simulée par toucher sur la carte.
- Points de route créés au toucher, éditables par déplacement ou par coordonnées en degrés décimaux, degrés/minutes ou degrés/minutes/secondes.
- La carte est en déplacement libre par défaut. Le bouton « Point » arme la création d’un point unique, puis revient automatiquement au déplacement.
- Rails créés sur la carte, déplaçables par leurs extrémités et modifiables par cap et longueur.
- Azimut et distance vers un point, en milles nautiques (NQ) ou mètres, avec guidage visuel à la boussole lorsque le téléphone fournit son orientation.
- Interrogation de la couche bathymétrique EMODnet, enregistrement local IndexedDB des points, routes et traces GPS, import et export JSON.
- Zoom tactile par pincement à deux doigts et affichage automatique des sondes EMODnet en mètres à partir du zoom 5.
- Coquille de l’application mise en cache pour une utilisation hors ligne après le premier chargement.

## Cartographie et limites

Les fonds sont chargés en ligne à la demande : OpenStreetMap (contexte), OpenSeaMap (aides à la navigation), contours et sondes de bathymétrie EMODnet. Les sondes apparaissent automatiquement sur la carte à partir du zoom 5. La couverture, les détails et le service de consultation dépendent de ces fournisseurs. Les cartes/tuiles ne sont pas pré-téléchargées et leur disponibilité hors ligne n’est pas garantie. Les valeurs EMODnet sont des données de modèle du relief, pas des sondes hydrographiques certifiées. Les cartes marines officielles et les instruments homologués restent indispensables à la navigation.

Les données utilisateur sont enregistrées dans la base IndexedDB du navigateur sur l’appareil. Exportez régulièrement un fichier JSON pour en conserver une copie. L’application nécessite HTTPS pour le GPS, l’installation PWA et le service worker.

## Première publication sur GitHub Pages

Une activation initiale est nécessaire : l’installation GitHub utilisée pour créer le dépôt ne dispose pas du droit d’activer Pages. Dans **Settings → Pages** du dépôt, sélectionnez **GitHub Actions** comme source de publication. Ensuite, relancez le workflow **Publier sur GitHub Pages** dans l’onglet **Actions**. Les mises à jour de `main` seront publiées automatiquement.

L’adresse du site est :

`https://odipld83-ui.github.io/navigation-nautique-mediterranee/`
