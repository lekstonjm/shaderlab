# ShaderLab

Éditeur de shaders GLSL en direct, dans l'esprit de Shadertoy, avec **Claude intégré** dans un chat : tu décris ce que tu veux, Claude écrit le shader, le compile, regarde le rendu et corrige ses erreurs tout seul.

Application **PWA** : installable sur ordinateur et mobile, fonctionne hors-ligne (sauf le chat).

## Fonctionnalités

- **Éditeur** CodeMirror (coloration, erreurs de compilation soulignées à la bonne ligne, `Ctrl+Entrée` pour compiler, compilation automatique).
- **Rendu WebGL2** compatible Shadertoy : `mainImage(out vec4 fragColor, in vec2 fragCoord)` avec `iResolution`, `iTime`, `iTimeDelta`, `iFrameRate`, `iFrame`, `iMouse`, `iDate`. Lecture/pause, remise à zéro, plein écran, FPS.
- **Chat avec Claude** (streaming) :
  - Claude utilise un outil `set_shader` : le code s'écrit **en direct** dans l'éditeur.
  - Boucle de correction automatique : les erreurs de compilation lui sont renvoyées, il corrige (jusqu'à 8 étapes).
  - Option : une **capture du rendu** lui est envoyée après compilation pour qu'il vérifie visuellement le résultat.
  - Le code courant lui est transmis quand tu l'as modifié à la main.
  - Réflexion (résumé) affichée, bouton Stop, choix du modèle (Opus 5.5 / Sonnet 5.5 / Haiku 5.5) et de l'effort.
- **Entrées** :
  - `iChannel0..3` : une image (importée) ou la caméra avant/arrière par canal, compatibles Shadertoy (`texture(iChannel0, uv)`, `iChannelResolution[4]`) ;
  - gestes : `iTouchCount`, `iTouch[5]` (position actuelle / de départ de chaque doigt), `iGesture` (zoom au pincement ou à la molette, rotation à deux doigts, déplacement à deux doigts) ;
  - capteurs : `iAcceleration` (accéléromètre, m/s², gravité incluse) et `iOrientation` (alpha, bêta, gamma en radians).
  Claude sait quelles entrées sont branchées et voit les images importées.
- **Plusieurs shaders** sauvegardés localement (IndexedDB), chacun avec sa conversation.
- Interface responsive avec onglets sur mobile.

## Démarrer

```bash
npm install
npm run dev       # serveur de dev
npm run build     # build de production dans dist/
npm run preview   # sert le build (avec le service worker)
```

Puis ouvre ⚙ **Réglages** et colle ta clé API Anthropic (https://console.anthropic.com).

## Clé API et sécurité

L'application est 100 % statique : le navigateur appelle directement `api.anthropic.com` avec **ta propre clé**, stockée uniquement dans le navigateur (IndexedDB). C'est adapté à un usage personnel. Pour une version publique partagée, il faudrait ajouter un petit backend proxy qui garde la clé côté serveur (et gère l'authentification / les quotas), puis pointer le SDK dessus via `baseURL`.

## Structure

| Fichier | Rôle |
|---|---|
| `src/renderer.ts` | Rendu WebGL2, uniforms Shadertoy, compilation et mapping des lignes d'erreur, capture d'image |
| `src/inputs.ts` | Canaux image / caméra (stockés par shader) et capteurs de mouvement |
| `src/editor.ts` | Éditeur CodeMirror 6 + diagnostics |
| `src/agent.ts` | Boucle agent Claude (SDK `@anthropic-ai/sdk`, streaming, outil `set_shader`, auto-correction) |
| `src/main.ts` | Interface : documents, chat, réglages |
| `src/storage.ts` | Persistance IndexedDB |
| `vite.config.ts` | Build + manifeste PWA / service worker |

## Déploiement (GitHub Pages, HTTPS)

Le workflow `.github/workflows/deploy.yml` construit et publie l'appli à chaque push.
Activation (une seule fois) : **Settings → Pages → Build and deployment → Source : GitHub Actions**.
L'appli est ensuite servie sur `https://lekstonjm.github.io/shaderlab/` (HTTPS requis pour l'installation PWA).
