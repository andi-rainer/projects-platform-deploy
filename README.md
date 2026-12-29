# projects-platform-deploy

Baut ein Projekt mit GitHub Actions und bringt es über eine Projects-Platform online: als eigenen Worker bei Cloudflare
oder als eigenes Projekt bei Vercel, je nachdem, wo die Plattform läuft.

## Verwenden

Die Plattform erzeugt diese Datei beim Verbinden eines Repos selbst. Sie liegt im Projekt unter
`.github/workflows/projects-platform.yml`:

```yaml
name: Projects-Platform

on:
  push:
    branches: ['main']
  workflow_dispatch:

permissions: {}

concurrency:
  group: projects-platform
  cancel-in-progress: true

jobs:
  deploy:
    permissions:
      contents: read
      id-token: write
    uses: andi-rainer/projects-platform-deploy/.github/workflows/deploy.yml@<Commit> # v2.1.0
    with:
      platform: https://projects.example.workers.dev
```

| Eingabe | Bedeutung |
| --- | --- |
| `platform` | Adresse der Plattform |
| `node-version` | Node.js-Version für den Build, ohne Angabe die aktuelle LTS-Version |

Ordner, Build-Skript und Ausgabeordner stehen in der Verwaltung der Plattform, nicht hier.

## Ablauf und Rechte

| Job | Aufgabe | Rechte |
| --- | --- | --- |
| Settings | fragt die Plattform, welche Projekte zu Repo und Branch gehören | `id-token: write` |
| Build | installiert Abhängigkeiten und baut | `contents: read` |
| Upload | meldet der Plattform die Dateien, schickt sie direkt an Cloudflare oder Vercel und prüft danach, dass die Adresse geschützt ist | `id-token: write` |

- Es gibt kein gespeichertes Secret. GitHub stellt jedem Lauf einen kurzlebigen Ausweis (OIDC) aus, den die
  Plattform prüft.
- Code des Projekts und seiner Abhängigkeiten läuft nur im Job „Build“. Dort lässt sich dieser Ausweis nicht anfordern.
- Alle Skripte kommen aus genau dem Commit, der im Workflow steht. Von der Plattform wird kein Code geladen.
- Der Schlüssel für Cloudflare oder Vercel bleibt auf der Plattform. Ein Lauf bekommt nur die Erlaubnis, die Dateien dieses einen
  Projekts hochzuladen. Sie gilt höchstens eine Stunde.
- Verwendete Actions sind auf Commits festgelegt.

## Preview ohne Repo

AI Agents können über den MCP-Server der Plattform auch einen fertigen Ordner hochladen. Den ganzen Befehl samt
`UPLOAD_TOKEN` gibt die Plattform aus. Das Token gilt für diesen einen Upload und höchstens eine Stunde:

```sh
PLATFORM=https://projects.example.workers.dev UPLOAD_TOKEN=… node deploy.mjs preview dist
```

Versteckte Dateien und `node_modules` werden nicht hochgeladen.

## Lokal ausprobieren

Im Ordner eines Projekts mit installierten Abhängigkeiten:

```sh
node /pfad/zu/projects-platform-deploy/deploy.mjs check
```

## Neue Version veröffentlichen

1. Änderung nach `main` bringen, die Tests müssen grün sein.
2. Versions-Tag setzen, z. B. `v1.0.1`. Ein veröffentlichter Tag wird nicht mehr verschoben.
3. In der Plattform Commit und Version in `shared/workflow.ts` eintragen.

Bestehende Projekte bleiben auf ihrer Version, bis ihre Workflow-Datei geändert wird. Passt eine alte Version nicht mehr
zur Plattform, kommt ihr Commit dort in die Liste der veralteten. „Neu bauen“ ersetzt die Datei dann.

Version 2 gehört zu Plattformen, die jedes Projekt als eigenen Worker betreiben. Projekte laufen damit unter der Wurzel
einer eigenen Adresse, Pfade in Dateien werden nicht mehr umgeschrieben. `_headers` und `_redirects` liest Cloudflare
selbst. Ab Version 2.1 gehen auch Plattformen auf Vercel, dort setzt die Plattform beide Dateien um. Version 2.2
ergänzt `preview`, für verbundene Repos ändert sie nichts.
