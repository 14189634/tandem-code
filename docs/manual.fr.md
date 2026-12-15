# Tandem Code · Manuel d'utilisation

[English](manual.en.md) | [中文](manual.zh.md) | [Русский](manual.ru.md) | **Français** | [Deutsch](manual.de.md) | [日本語](manual.ja.md)

> Version 0.0.1 · 2026-12-13

---

## 0. Ce que c'est

**En une phrase : c'est un copilote, pas un pilote automatique.**

Il n'insère pas de code pendant que vous tapez, ne part pas modifier dix fichiers, et ne choisit pas votre architecture à votre place.

Il fait trois choses :

1. **Rend visible** — après une modification, il annonce « 3 nouvelles erreurs, 5 disparues »
2. **Localise le problème** — 12 erreurs sont généralement une seule cause racine répercutée 12 fois
3. **Propose des options** — avant de changer du code, il donne 3 approches avec leur coût, et vous choisissez

Il ne fait pas trois choses :

- ❌ Modifier des fichiers tout seul (sauf la modification que vous appliquez explicitement)
- ❌ Décider « faut-il changer ceci »
- ❌ Apparaître quand vous ne l'avez pas demandé

**Principe central** : toute opération qui touche au code affiche un aperçu et attend votre confirmation. `Ctrl+Z` fonctionne toujours.

---

## 1. Installation

### Option A : installer le VSIX (usage quotidien)

**Prérequis** : VS Code 1.146 ou plus récent.

**Étape 1 — obtenir le paquet.** Deux moyens :

*Le compiler vous-même* (recommandé, toujours le code le plus récent) :

```bash
git clone https://github.com/14189634/tandem-code.git
cd tandem-code
node esbuild.mjs
npx @vscode/vsce package --no-dependencies -o tandem-code.vsix
```

Cela produit `tandem-code.vsix` (~57 Ko) dans le répertoire courant.

*Ou* télécharger `tandem-code.vsix` depuis la page [Releases](https://github.com/14189634/tandem-code/releases).

**Étape 2 — installer :**

1. `Ctrl+Shift+X` pour ouvrir la vue Extensions
2. Cliquer sur `...` (Actions supplémentaires) en haut à droite
3. Choisir **Installer depuis un VSIX...**
4. Sélectionner le fichier `.vsix`, attendre quelques secondes
5. Au message « Terminé », cliquer sur **Recharger**

**Vérifier** : `Ctrl+Shift+P` → taper `Tandem` → une liste de commandes `Tandem: …` doit apparaître. Le compteur d'erreurs (du type `⊗ 12`) apparaît à droite de la barre d'état.

> Si VS Code signale un éditeur non vérifié, choisissez **Installer quand même**. Le paquet n'est pas signé — vous l'avez compilé localement.

### Option B : mode développement (pour modifier l'extension elle-même)

1. Ouvrir le dossier `编程助手` dans VS Code (**ce dossier lui-même**, pas son parent)
2. Appuyer sur `F5`
3. Une seconde fenêtre VS Code apparaît, intitulée `[Extension Development Host]`
4. Cette fenêtre exécute le code le plus récent. Après modification :
   - `Ctrl+R` dans la fenêtre hôte pour recharger
   - `Ctrl+Shift+B` pour recompiler

> **Piège** : ne lancez pas avec `code --extensionDevelopmentPath=... <dossier>` depuis un terminal. VS Code 1.150 ignore le second argument et vous obtenez une fenêtre vide. Utilisez `F5`, ou ouvrez le dossier via l'interface.

### Désinstallation

`Ctrl+Shift+X` → chercher `Tandem` → Désinstaller. Les réglages et la clé API sont supprimés en même temps.

---

## 2. Première configuration

### 2.1 Définir la clé API (obligatoire)

L'extension n'embarque pas de modèle ; elle s'adresse à tout point d'accès compatible OpenAI.

1. `Ctrl+Shift+P` → `Tandem: 设置 API Key` *(définir la clé API)* → Entrée
2. Coller la clé
3. Entrée

**Où vit la clé** : dans le SecretStorage de VS Code (chiffrement au niveau de l'OS). Elle n'est jamais écrite dans `settings.json` et n'entre jamais dans git.

**Point d'accès par défaut** : `https://opencode.ai/zen/go/v1`, modèle par défaut `deepseek-v4.1-flash`. Modifiez `tandem.provider.baseUrl` pour en utiliser un autre.

### 2.2 Lancer le diagnostic pour vérifier la connexion

1. `Ctrl+Shift+P` → `Tandem: 诊断（环境与延迟）` *(diagnostic)*
2. Regarder le panneau **Sortie** (`Ctrl+Shift+U`, puis choisir `Tandem Code`)

Vous devriez voir :

```
=== 环境 ===
VS Code 1.150.0 · Node 24.22.3
=== 设置 ===
baseUrl: https://opencode.ai/zen/go/v1
fastModel: deepseek-v4.1-flash
...
=== 一次真实请求 ===
HTTP 200 · 首正文 2175 ms · 返回「就绪」
=== 推理参数探测 ===
reasoning_effort=high   → HTTP 200 · 推理 0 字    ← piège, à ne pas utiliser
thinking_budget=2048    → HTTP 200 · 推理 73 字   ← à utiliser
enable_thinking=true    → HTTP 200 · 推理 80 字
```

**Tant que la ligne « une vraie requête » indique HTTP 200, la connexion fonctionne.**

### 2.3 Lancer l'auto-test (fortement recommandé)

`Ctrl+Alt+T` (ou la palette : `Tandem: 自检写通道`).

Il simule entièrement en mémoire « appliquer → annuler → divers refus ». Vos fichiers sur disque ne sont jamais touchés.

Attendez-vous à :

```
══════ 11/11 通过 ══════
```

**Si quelque chose échoue**, n'utilisez pas encore les fonctions de réécriture — envoyez le contenu du panneau Sortie au mainteneur.

---

## 3. Quatre scénarios

### Scénario 1 : « Je viens de modifier, ai-je cassé quelque chose ? »

**Regardez la barre d'état.** Le compteur `⊗ 12` à droite.

- Le nombre **augmente** → vous avez introduit de nouvelles erreurs
- Le nombre **diminue** → vous progressez
- Le nombre **ne change pas** → votre modification n'a pas affecté le compte

Pour le détail : palette de commandes → `Tandem: 查看报错变化` *(variations des diagnostics)* :

```
新增 3 条：
  user-usage.ts:12  TS2362  ...
消失 5 条：
  ...
```

**Comment ça marche** : il suit *quelles* erreurs, pas *combien*. La clé est `(fichier, code d'erreur, message normalisé)` — **sans numéros de ligne, volontairement**, donc insérer une ligne vide ne produit pas « tout a changé ».

**Point de référence manuel** : avant un gros refactoring, lancez `Tandem: 把当前报错记为基线` ; toutes les variations ultérieures seront mesurées par rapport à ce point.

---

### Scénario 2 : « Beaucoup d'erreurs, aucune idée par où commencer »

**Appuyez sur `Ctrl+Alt+A`** (curseur n'importe où dans un éditeur).

En ~0,1 s, le panneau Sortie affiche :

```
[归因] 读到诊断：3 个文件 / 15 条（scope=workspace）
[归因] 分段：采集 12ms · 符号+定义 45ms · 扇入引用 40ms

根因 1（9 条报错，2 个文件）
  User.id   定义在 user-model.ts:12
  └─ 这 9 条报错都指向这一个字段的类型
```

**L'idée clé** : 12 erreurs sont rarement 12 problèmes. C'est généralement **une seule cause racine répercutée 12 fois**.

Le regroupement se fait par *symbole visé par l'erreur*, pas par texte du message. Ainsi neuf messages différents sur `u.id` se réduisent à un seul `User.id`.

**Trié par rayon d'impact** : les causes racines avec le plus d'erreurs viennent en premier. Corrigez-la et toute une série disparaît.

**Remarque** : la sortie affiche « diagnostics lus : N fichiers / M éléments ». Si ce nombre est bien inférieur à celui du panneau Problèmes de VS Code, voir la limitation ① ci-dessous.

---

### Scénario 3 : « Je ne comprends pas ce code »

Trois points d'entrée :

| Je veux savoir | Comment | Durée |
|---|---|---|
| À quoi sert ce fichier | palette : `Tandem: 这个文件是干什么的` | ~5 s |
| Ce que signifie la sélection | `Ctrl+Alt+E` (**sélection requise**) | ~5 s |
| Le squelette du projet | `Ctrl+Alt+M` | ~10 s |

`Ctrl+Alt+M` ouvre un **panneau de carte structurelle** dans la zone d'édition, listant les principaux exports de chaque fichier, les relations d'appel entre fonctions et classes, et ce qui est point d'entrée versus utilitaire.

**Cette couche ne modifie jamais le code.** Utilisez-la librement.

---

### Scénario 4 : « Je dois modifier du code sans que l'IA s'emballe »

C'est le chemin qui demande du soin. Quatre étapes, toutes visibles.

#### Étape 1 — Demander des options (ne change rien)

**Sélectionnez le code** → `Ctrl+Alt+K`

Attendez ~28 secondes (le modèle raisonne, il n'est pas bloqué). Le panneau Sortie affiche 3 options :

```
[suggest] 3 个方案：
  1. 逐处 Number() 强转，就地消错 · 19 行
  2. 抽一个带校验的 toNumericId 助手（推荐）· 29 行
  3. 模型侧加 idNum，消费方只读数字 · 20 行
[suggest] 模型 deepseek-v4.1-flash · 推理预算 2048 · 实际推理 8548 字 · 首正文 28239 ms
```

**Pas un octet n'est modifié.** Vous regardez simplement des choix.

Chaque option indique quels fichiers elle touche, combien de lignes environ, les risques, et combien de sites d'appel sont concernés.

#### Étape 2 — Réécrire (également en aperçu seul)

**Sélectionnez le code** → `Ctrl+Alt+R`

Une boîte de saisie demande comment modifier. En langage courant :

```
valider id : rejeter les entiers non positifs, retourner undefined
```

Après ~14 s, un **aperçu diff** s'ouvre :

```
Tandem 预览 · 改写：给 findUser 加上参数校验
```

Ancien code à gauche, code proposé à droite, ajouts et suppressions colorés.

**Votre fichier est toujours intact. Rien n'a changé sur le disque.**

#### Étape 3 — Appliquer

Si le diff convient, appuyez sur **`Ctrl+Alt+Enter`**.

> **Pourquoi un raccourci plutôt qu'un bouton** : une notification « Appliquer / Abandonner » apparaît, mais elle se ferme automatiquement au bout d'une quinzaine de secondes. Le raccourci est toujours disponible.

Après application : le contenu du fichier change, le titre affiche un point (modifié), **mais ce n'est pas encore enregistré sur le disque**.

#### Étape 4 — Vérifier, puis enregistrer ou annuler

- Ça semble correct → `Ctrl+S`
- Ça semble faux → **`Ctrl+Z`**, une pression revient à l'original
- Tout jeter → `Tandem: 从快照恢复` *(restaurer depuis l'instantané)*

**Pourquoi pas d'enregistrement automatique** : c'est votre projet. L'extension modifie le tampon ; c'est vous qui décidez quand écrire sur le disque. Jusque-là, vous pouvez changer d'avis.

---

### Bonus : piloter par commentaires (`@tandem`)

Écrivez un commentaire, laissez l'extension remplir l'implémentation.

1. Écrivez le commentaire dans le code :

   ```ts
   // @tandem lire config.json, retourner l'objet analysé, ou null en cas d'échec
   export function loadConfig(): Config | null {
     // curseur ici
   }
   ```

2. Un CodeLens apparaît au-dessus de la fonction : `Tandem: 生成实现`

3. Cliquez dessus, ou appuyez sur **`Ctrl+Alt+J`**

4. Attendez le diff, puis `Ctrl+Alt+Enter`

**La garantie la plus importante** : **il ne modifiera jamais le commentaire que vous avez écrit.**

Ce n'est pas obtenu en demandant gentiment au modèle. C'est une vérification stricte dans le code : avant d'appliquer, les lignes de commentaire d'origine sont extraites et comparées octet par octet au texte généré. Si elles manquent, l'écriture est refusée avec « le code généré toucherait votre commentaire @tandem, écriture refusée ».

**Pourquoi c'est important** : votre commentaire est l'exigence ; la sortie de l'IA est l'implémentation. Si l'implémentation peut réécrire l'exigence, toute la collaboration s'effondre.

#### Note pour la 0.0.9 : `@use` et le plancher de délai

La version 0.0.9 ajoute une syntaxe explicite `@use` pour déclarer du contexte supplémentaire sous un commentaire `@tandem`, et elle modifie le plancher de délai d'attente ainsi que la nouvelle tentative automatique des commandes d'explication. Cette section n'est pas encore traduite en français — le détail se trouve dans les sections correspondantes du manuel chinois `docs/manual.zh.md` (`@use` dans la section 3, comportement de délai dans la limitation ⑦ et la section 7). La version 0.1.0 ajoute la commande `检索自检` (auto-test de récupération) `Tandem: 检索自检（v0.2）`, accessible depuis la palette de commandes ; cette explication n'est pas encore traduite en français — voir le manuel chinois `docs/manual.zh.md`.

---

## 4. Commandes et raccourcis

### Avec raccourci (8)

| Touches | Action | Requiert | Durée |
|---|---|---|---|
| `Ctrl+Alt+A` | Attribuer les erreurs aux causes racines | curseur dans l'éditeur | 0,1 s |
| `Ctrl+Alt+K` | Proposer des options | **sélection** | ~28 s |
| `Ctrl+Alt+R` | Réécrire la sélection | **sélection** | ~14 s |
| `Ctrl+Alt+E` | Expliquer la sélection | **sélection** | ~5 s |
| `Ctrl+Alt+M` | Carte structurelle | curseur dans l'éditeur | ~10 s |
| `Ctrl+Alt+J` | Générer depuis `@tandem` | curseur dans l'éditeur | ~15 s |
| `Ctrl+Alt+Enter` | Appliquer la modification en attente | curseur dans l'éditeur | instantané |
| `Ctrl+Alt+T` | Auto-test du chemin d'écriture | curseur dans l'éditeur | ~15 s |

**Attention à « sélection »** : `K` / `R` / `E` exigent réellement du texte surligné. Placer le curseur dans une fonction ne suffit pas — c'est délibéré, pour éviter les déclenchements accidentels.

### Palette de commandes uniquement (`Ctrl+Shift+P`, taper `Tandem`)

| Commande | Rôle |
|---|---|
| `Tandem: 诊断（环境与延迟）` | Vérifier la configuration et la connexion |
| `Tandem: 设置 API Key` / `清除 API Key` | Gérer les identifiants |
| `Tandem: 查看报错变化` | Lister les diagnostics nouveaux/disparus vs la référence |
| `Tandem: 把当前报错记为基线` | Définir la référence manuellement |
| `Tandem: 清除报错基线` | Effacer la référence |
| `Tandem: 这个文件是干什么的` | Expliquer le fichier entier |
| `Tandem: 解释这个报错` | Expliquer le diagnostic sous le curseur |
| `Tandem: 批量修复根因（P3）` | **Masquée par défaut**, voir ci-dessous |
| `Tandem: 从快照恢复` | Annuler une modification P3 |

### Correction par lots (P3) : désactivée par défaut

C'est la seule fonction où l'IA écrit directement dans vos fichiers ; elle n'apparaît donc pas tant qu'elle n'est pas activée.

**Activer** : réglages → chercher `tandem.p3.enabled` → cocher.

**Ce qu'elle fait** : non pas « changer 11 endroits », mais « changer 1 définition pour que 11 erreurs disparaissent ».

**Quatre garde-fous** :

1. Affiche d'abord une **liste d'impact** (quel symbole, quels fichiers, combien de références)
2. Montre une **confirmation modale** (rien ne se passe sans cliquer sur Continuer)
3. Prend un **instantané** avant modification (`.tandem/snapshots/`)
4. Fait une **vérification différentielle** après (le nombre de nouvelles erreurs doit tomber à 0, sinon avertissement)

**Conseil** : utilisez-la d'abord en lecture seule — lancez-la, lisez la liste d'impact, puis annulez. Ne la laissez vraiment modifier qu'une fois que vous avez confiance en son calcul.

---

## 5. Réglages

`Ctrl+,` → chercher `tandem`.

### Modèle

| Réglage | Défaut | Remarque |
|---|---|---|
| `tandem.provider.baseUrl` | `https://opencode.ai/zen/go/v1` | Préfixe API ; `/chat/completions` est ajouté |
| `tandem.provider.fastModel` | `deepseek-v4.1-flash` | Tâches courtes fréquentes |
| `tandem.provider.strongModel` | `deepseek-v4.1-flash` | Inutilisé actuellement. Toute la génération passe par fastModel + budget de raisonnement |
| `tandem.provider.timeoutMs` | `30000` | Délai par requête. **Le code impose un plancher de 180 s** |
| `tandem.provider.temperature` | `0.2` | 0,1–0,3 recommandé pour du code |
| `tandem.provider.thinkingBudget` | `2048` | **Budget de raisonnement**. Voir ci-dessous |

**À propos de `thinkingBudget`** — le réglage le plus important.

Il achète *un raisonnement plus long*, pas un modèle plus lent. Mesures :

- `v4-pro` (modèle lent) : 2 options, ~120 s
- `v4-flash` + `thinkingBudget=2048` : **3 options, 28 s**, avec 8548 caractères de raisonnement

**N'utilisez pas `reasoning_effort`** : ce point d'accès renvoie HTTP 200 mais comprime le raisonnement à **0 caractère** — un échec silencieux, le pire à déboguer.

La valeur 0 omet le paramètre et utilise la valeur par défaut du serveur.

### Diagnostics

| Réglage | Défaut | Remarque |
|---|---|---|
| `tandem.diagnostics.enabled` | `true` | Compteur dans la barre d'état. Désactivé = pas de collecte |
| `tandem.diagnostics.scope` | `workspace` | `workspace` = fichiers du projet ; `all` = inclut les dépendances |
| `tandem.diagnostics.debounceMs` | `800` | Les diagnostics scintillent pendant la frappe |
| `tandem.diagnostics.autoBaseline` | `true` | Enregistrer la référence à l'activation |
| `tandem.diagnostics.minSeverity` | `error` | L'attribution ne regarde qu'à ce niveau et au-dessus |

**À propos de `minSeverity`** : la valeur `error` par défaut est délibérée. Les vrais projets génèrent des centaines d'avertissements markdownlint / eslint ; « ligne vide requise autour d'une liste » et une erreur de type ne sont pas comparables en valeur de correction. Les mélanger par nombre enterre 9 vraies erreurs sous 161 avertissements de formatage.

Passez à `warning` ou `all` pour les inclure.

---

## 6. Limitations connues

### ① L'attribution ne voit que les fichiers ouverts

**C'est celle à retenir.**

Le serveur TypeScript n'analyse que les fichiers **ouverts**. Une erreur dans un fichier que vous n'avez jamais ouvert est invisible pour `Ctrl+Alt+A`.

Mesure : un dossier avec 15 erreurs `tsc` n'a fourni qu'un seul diagnostic à l'extension, parce qu'un seul fichier était ouvert.

**Contournement** : ouvrez d'abord les fichiers concernés (`Ctrl+P` pour l'ouverture rapide ; inutile de les lire, il suffit de les ouvrir). Ou comparez avec le compte du panneau Problèmes de VS Code — un grand écart indique cette cause.

La valeur `workspace` de `tandem.diagnostics.scope` signifie « fichiers ouverts dans l'espace de travail », pas « tout le projet ».

### ② Trois raccourcis exigent une sélection

`Ctrl+Alt+K` / `R` / `E` exigent `editorHasSelection`.

Les presser avec le curseur dans une fonction ne fait **rien, sans aucun retour**. Cela évite les accidents mais n'est pas accueillant pour les débutants.

### ③ La notification d'application expire

Après la génération, une notification « Appliquer / Abandonner » apparaît. Elle **se ferme automatiquement au bout d'une quinzaine de secondes** ; une fois partie, impossible de cliquer.

C'est pourquoi **Appliquer a le raccourci `Ctrl+Alt+Enter`**.

### ④ Appliquer n'enregistre pas

Après `Ctrl+Alt+Enter`, le fichier est **modifié mais non enregistré** (point dans le titre). Appuyez vous-même sur `Ctrl+S`.

Délibéré : votre projet, vous décidez quand écrire sur le disque. Jusque-là `Ctrl+Z` annule.

### ⑤ La palette n'affiche parfois que 13 des 18 commandes

Mesure : les 18 commandes sont enregistrées et déclarées dans `package.json`, pourtant la palette n'en liste parfois que 13.

`批量修复根因（P3）` est masquée par `enablement: config.tandem.p3.enabled` (faux par défaut) — c'est attendu. La raison pour les autres n'est pas encore identifiée.

**Atténuation** : chaque action critique possède un raccourci, la palette n'est pas indispensable.

### ⑥ Pas de complétion en temps réel

Cette machine (GPU intégré AMD, 0,5 Go de VRAM utilisable) ne peut pas héberger un modèle local 7B. Le ghost text temps réel demande au moins 4–5 Go de VRAM.

La complétion est donc **déclenchée manuellement** : `Ctrl+Alt+R` affiche un diff, au lieu d'un texte qui surgit pendant la frappe.

### ⑦ Les gros fichiers peuvent expirer

Les requêtes sont plafonnées à 180 secondes. Une fonction de plusieurs centaines de lignes peut ne pas finir à temps.

**Contournement** : réduisez la sélection.

---

## 7. Dépannage

### Rien ne se passe

1. Vérifiez le panneau **Sortie** (`Ctrl+Shift+U` → `Tandem Code`). Chaque opération y écrit
2. Aucun journal du tout → la commande n'a pas été déclenchée. Avez-vous sélectionné du texte ? (limitation ②)
3. Journal présent mais en erreur → voir ci-dessous

### `Tandem: 请求失败：The operation was aborted due to timeout`

- Modèle trop lent ou réseau trop mauvais
- Vérifiez `tandem.provider.timeoutMs` (le code impose un plancher de 180 s)
- Lancez le diagnostic pour voir la latence réelle d'une requête

### `HTTP 401` / `403`

Clé API incorrecte. Relancez `Tandem: 设置 API Key`.

### `HTTP 400 MissingSessionID`

Ce point d'accès exige un en-tête `x-opencode-session`. L'extension le génère automatiquement. Si l'erreur persiste, lancez le diagnostic pour voir si un identifiant de session a été créé.

### L'attribution dit « 本次未读到诊断 » (aucun diagnostic lu)

Le panneau Sortie affiche une auto-vérification en trois étapes :

1. Un espace de travail est-il ouvert ?
2. Des fichiers sont-ils ouverts ?
3. `minSeverity` a-t-il tout filtré ?

Suivez-les dans l'ordre. La cause la plus fréquente est **aucun espace de travail ouvert** (vous avez ouvert un fichier, pas un dossier).

### Écriture refusée avec « 会动到你的 @tandem 注释 »

La protection s'est déclenchée. Ce n'est pas un bug.

Cause : le code généré a altéré une ligne de commentaire (ne serait-ce que l'indentation).

**Contournement** : reformulez et réessayez, ou déplacez le commentaire hors de la plage générée.

### L'auto-test a des FAIL

Envoyez au mainteneur la section complète `══════ Tandem 写通道自检 ══════` du panneau Sortie.

---

## 8. Où se trouve quoi

| Élément | Emplacement |
|---|---|
| Code source | `src/` |
| Sortie compilée | `out/extension.js` |
| Document de conception (chinois) | `具体实施.md` |
| Référence des erreurs | `workspaceState` de VS Code (par espace de travail) |
| Cache d'explications | `<projet>/.tandem/cache/summaries.json` |
| Instantanés P3 | `<projet>/.tandem/snapshots/<horodatage>/` |
| Journal de latence | `<projet>/.tandem/logs/latency.log` |
| Clé API | Stockage chiffré de l'OS (dans aucun fichier) |

**Ajoutez `.tandem/` à votre `.gitignore`** — c'est le cache de l'extension, pas votre code.

---

## En une ligne

**Commencez en lecture seule** : `Ctrl+Alt+A` pour les causes racines, `Ctrl+Alt+M` pour la structure, `Ctrl+Alt+E` pour comprendre le code.

**Puis touchez au code** : `Ctrl+Alt+R` pour voir un diff, `Ctrl+Alt+Enter` pour appliquer, `Ctrl+Z` pour annuler.

**Attendez pour les modifications par lots** : laissez `tandem.p3.enabled` désactivé, ou activez-le mais en lecture seule.
