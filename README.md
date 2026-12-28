# projects-platform-deploy

Baut ein Projekt mit GitHub Actions und lädt die fertigen Dateien auf eine Projects-Platform hoch.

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
    uses: andi-rainer/projects-platform-deploy/.github/workflows/deploy.yml@<Commit> # v1.0.0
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
| Upload | lädt die fertigen Dateien hoch, ohne sie auszuführen | `id-token: write` |

- Es gibt kein gespeichertes Secret. GitHub stellt jedem Lauf einen kurzlebigen Ausweis (OIDC) aus, den die
  Plattform prüft.
- Code des Projekts und seiner Abhängigkeiten läuft nur im Job „Build“. Dort lässt sich dieser Ausweis nicht anfordern.
- Alle Skripte kommen aus genau dem Commit, der im Workflow steht. Von der Plattform wird kein Code geladen.
- Verwendete Actions sind auf Commits festgelegt.

## Lokal ausprobieren

Im Ordner eines Projekts mit installierten Abhängigkeiten:

```sh
node /pfad/zu/projects-platform-deploy/deploy.mjs check --path=mein-projekt
```

## Neue Version veröffentlichen

1. Änderung nach `main` bringen, die Tests müssen grün sein.
2. Versions-Tag setzen, z. B. `v1.0.1`. Ein veröffentlichter Tag wird nicht mehr verschoben.
3. In der Plattform Commit und Version in `shared/workflow.ts` eintragen.

Bestehende Projekte bleiben auf ihrer Version, bis ihre Workflow-Datei geändert wird.
