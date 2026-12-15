# Tandem Code · 共驾

[English](README.en.md) | [中文](README.md) | [Русский](README.ru.md) | **Français** | [Deutsch](README.de.md) | [日本語](README.ja.md)

> Lire · Ne pas casser · Comprendre — une seconde paire d'yeux qui vit dans votre éditeur.

Vous aide à **voir où est l'erreur, ce que fait ce code et comment aborder la modification**. C'est vous qui écrivez le code.

**C'est un copilote, pas un pilote automatique** : il ne modifie pas les fichiers de lui-même, ne décide pas à votre place et n'apparaît pas sans demande.

---

## Démarrage rapide

1. **Installer** — `Ctrl+Shift+X` → `...` dans la vue Extensions → *Installer depuis un VSIX* → choisir `tandem-code.vsix`
2. **Configurer** — `Ctrl+Shift+P` → `Tandem: 设置 API Key` *(définir la clé API)*
3. **Vérifier** — `Ctrl+Shift+P` → `Tandem: 诊断（环境与延迟）` *(diagnostic)* — une ligne `HTTP 200` signifie que la connexion fonctionne
4. **Auto-test** — `Ctrl+Alt+T` — attendez-vous à `11/11 通过` *(11 sur 11 réussis)*

**Guide complet : [docs/manual.fr.md](docs/manual.fr.md)** — détails d'installation, quatre scénarios, limitations connues, dépannage.

> **À propos des noms de commandes.** Les titres des commandes sont en chinois ; leur sens en français est indiqué entre parenthèses. Les identifiants de commande sont des chaînes anglaises stables (`tandem.rewriteSelection`, etc.) si vous préférez définir vos propres raccourcis.

---

## Les huit raccourcis

| Touches | Action | Requiert | Durée |
|---|---|---|---|
| `Ctrl+Alt+A` | Attribuer les erreurs aux causes racines | curseur dans l'éditeur | 0,1 s |
| `Ctrl+Alt+K` | Proposer quelques options | **texte sélectionné** | ~28 s |
| `Ctrl+Alt+R` | Réécrire la sélection | **texte sélectionné** | ~14 s |
| `Ctrl+Alt+E` | Expliquer la sélection | **texte sélectionné** | ~5 s |
| `Ctrl+Alt+M` | Carte structurelle du projet | curseur dans l'éditeur | ~10 s |
| `Ctrl+Alt+J` | Générer depuis un commentaire `@tandem` | curseur dans l'éditeur | ~15 s |
| `Ctrl+Alt+Enter` | Appliquer la modification en attente | curseur dans l'éditeur | instantané |
| `Ctrl+Alt+T` | Auto-test du chemin d'écriture | curseur dans l'éditeur | ~15 s |

---

## État d'avancement

| Étape | État |
|---|---|
| M1 Instantané des diagnostics + comparaison | ✅ Terminé |
| M2 Attribution des erreurs | ✅ Terminé (**0,1 s** à chaud) |
| M3 Panneau des causes racines | ✅ Terminé |
| M4 Propositions d'options | ✅ Terminé (**28 s / 3 options**) |
| M5 Chemin de réécriture | ✅ Terminé (auto-test **11/11**) |
| M6 Correction par lots | ⚠️ Code terminé, désactivé par défaut |
| M7 Complétion locale | ⬜ Non commencé (limite matérielle, voir limitation ⑥) |

Assertions de test : **333** (7 suites + 11 pour le chemin d'écriture).

---

## Principes de conception

- **Les trois premières couches (diagnostic / compréhension / options) ne touchent pas une seule ligne de votre code** — utilisation sans risque
- **Le chemin d'écriture n'a qu'une seule forme** : aperçu → votre confirmation → application, et `Ctrl+Z` fonctionne toujours
- **Demander et modifier sont strictement séparés** : proposer des options ne touche à rien ; réécrire ne propose pas d'options
- **Vos commentaires `@tandem` ne sont jamais modifiés** — vérifié par comparaison octet par octet dans le code, pas par la formulation du prompt
- **Appliquer n'enregistre pas automatiquement** — c'est votre projet, vous décidez quand écrire sur le disque

---

## Limitations connues (résumé)

Liste complète dans [docs/manual.fr.md](docs/manual.fr.md) §6.

1. **L'attribution ne voit que les fichiers ouverts** — le serveur TypeScript n'analyse pas les fichiers non ouverts
2. `Ctrl+Alt+K` / `R` / `E` exigent **une véritable sélection** ; placer le curseur dans une fonction ne fait rien
3. La notification d'application expire — c'est pourquoi `Ctrl+Alt+Enter` existe
4. Après application, le fichier est **modifié mais non enregistré** — appuyez vous-même sur `Ctrl+S`
5. La palette de commandes n'affiche parfois que 13 des 19 commandes — chaque action critique possède un raccourci
6. **Pas de complétion en temps réel** — cette machine dispose de 0,5 Go de VRAM utilisable ; un modèle local 7B n'y tient pas

---

## Notes techniques

- Aucune dépendance à l'exécution ; un seul fichier compilé `out/extension.js` (~158 Ko)
- La logique pure est séparée de l'API VS Code, donc testable avec un simple `node --no-warnings`
- Client LLM en streaming écrit à la main (Node `fetch` + analyse SSE manuelle), sans SDK

Document de conception (en chinois) : [具体实施.md](具体实施.md).

---

## Contribuer

Les issues et pull requests sont bienvenues — en particulier :

- Des cas reproductibles où l'attribution manque des erreurs
- Des projets où la palette de commandes masque des commandes (limitation ⑤)
- Des retours de non-chinois : les titres des commandes sont actuellement uniquement en chinois

## Licence

[MIT](LICENSE)
