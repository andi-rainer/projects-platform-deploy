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

## Next.js mit Server

Läuft die Plattform auf Cloudflare, bekommen Projekte mit Next.js einen Server: SSR, Streaming, Route Handler, Middleware,
Server Actions und ISR. Am Projekt ändert sich dafür nichts. Nach dem normalen `next build` macht
[OpenNext](https://opennext.js.org/cloudflare) daraus einen Worker, die Dateien dazu liegen in `next/`:

| Datei | Aufgabe |
| --- | --- |
| `package.json`, `package-lock.json` | legen die Versionen von OpenNext und Wrangler fest |
| `open-next.config.mjs`, `cache.mjs`, `storage.mjs` | Cache für ISR, `fetch` und Tags in einem Durable Object des Projekts |
| `worker.mjs`, `prepare.mjs` | Einstieg des Workers |
| `own-address.mjs` | leitet Aufrufe der eigenen Adresse intern an denselben Worker, statt an die Zugangsprüfung |

Ein statischer Export bleibt es, wenn die Konfiguration `output: 'export'` enthält, in der Verwaltung ein Ausgabeordner
steht, die Plattform auf Vercel läuft oder Next.js älter ist als 15.5.31 bzw. 16.5.2.

Wrangler bündelt nur und meldet sich nirgends an. Womit der Worker verbunden wird, entscheidet allein die Plattform.
Der fertige Code darf 25 MB groß sein.

Bei einer neuen Version von OpenNext die unterstützten Versionen in `runsOnServer` mit dessen `peerDependencies`
abgleichen und einen Build mit `check --server` ausprobieren.

## Astro mit Server

Rendert ein Astro-Projekt mit [`@astrojs/cloudflare`](https://docs.astro.build/en/guides/integrations-guide/cloudflare/) auf
dem Server, bekommt es auf Cloudflare ebenfalls einen Worker. Wrangler bündelt alles zu einer Datei, die Dateien dazu
liegen in `astro/`: `worker.mjs` ist der Einstieg, `pages.mjs` findet vorgerenderte Seiten. Die Plattform bietet weder KV
noch Images an, deshalb gehört in `astro.config.mjs`:

```js
output: 'server',
session: false,
adapter: cloudflare({ imageService: 'passthrough' }),
```

Ohne diesen Adapter oder mit eingetragenem Ausgabeordner bleibt Astro statisch.

`page-cache.mjs` hält fertige Seiten im Durable Object des Projekts, weil Rendern oft mehr als die 10 ms Rechenzeit des
kostenlosen Tarifs braucht. Wie lange, gibt die Plattform je Projekt mit `PAGE_CACHE_SECONDS` vor. Ist die Zeit um, kommt
noch einmal die alte Seite, und eine eigene Anfrage rendert die neue. Schlägt das fehl, bleibt die alte.

- Gespeichert wird nur HTML mit Status 200, ohne `Set-Cookie`, ohne `Vary` (außer `Accept-Encoding`) und ohne `private`,
  `no-store` oder `no-cache` in `Cache-Control`.
- Anfragen mit Cookies, `Authorization` oder Suchparametern gehen immer an Astro.
- `X-Platform-Cache` nennt in der Antwort die Herkunft: `new`, `fresh` oder `old`.
- Jeder Build beginnt mit einem leeren Cache.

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

Mit `--server` baut es Next.js und Astro wie für eine Plattform auf Cloudflare.

## Neue Version veröffentlichen

1. Änderung nach `main` bringen, die Tests müssen grün sein.
2. Versions-Tag setzen, z. B. `v1.0.1`. Ein veröffentlichter Tag wird nicht mehr verschoben.
3. In der Plattform Commit und Version in `shared/workflow.ts` eintragen.

Bestehende Projekte bleiben auf ihrer Version, bis ihre Workflow-Datei geändert wird. Passt eine alte Version nicht mehr
zur Plattform, kommt ihr Commit dort in die Liste der veralteten. „Neu bauen“ ersetzt die Datei dann.

Version 2 gehört zu Plattformen, die jedes Projekt als eigenen Worker betreiben. Projekte laufen damit unter der Wurzel
einer eigenen Adresse, Pfade in Dateien werden nicht mehr umgeschrieben. `_headers` und `_redirects` liest Cloudflare
selbst. Ab Version 2.1 gehen auch Plattformen auf Vercel, dort setzt die Plattform beide Dateien um. Version 2.2
ergänzt `preview`, für verbundene Repos ändert sie nichts. Ab Version 2.3 läuft Next.js mit Server, sobald die Plattform
das anbietet. Version 2.3.1 lässt Projekte ihre eigene Adresse aufrufen und `next/image` Bilder in passender Größe laden. Ab Version 2.4
läuft auch Astro mit Server. Version 2.5 speichert dessen Seiten, wenn die Plattform eine Zeit vorgibt.
