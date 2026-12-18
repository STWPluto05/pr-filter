# PR Filter

Un filtro **gratuito** per le pull request su GitHub. Controlla ogni PR con regole semplici e trasparenti,
le dà un punteggio da 0 a 100, mette un'etichetta, spiega il perché in un commento e ogni giorno
ti mostra tutte le PR aperte in ordine di priorità.

- **Costo zero**: gira dentro GitHub Actions con il `GITHUB_TOKEN` automatico. Nessun server, nessuna API key.
- **Zero dipendenze**: solo Node.js standard, niente `npm install`.
- **Sicuro**: non scarica né esegue mai il codice della PR; legge solo i metadati tramite API.
- **Prudente**: di default segnala e basta. La chiusura automatica dello spam va attivata a mano.

## Installazione (2 minuti)

Crea il file `.github/workflows/pr-filter.yml` nel tuo repository con questo contenuto
(è lo stesso di [`examples/workflow.yml`](examples/workflow.yml)):

```yaml
name: PR Filter
on:
  pull_request_target:
    types: [opened, edited, synchronize, reopened, ready_for_review]
  schedule:
    - cron: '0 7 * * *'
  workflow_dispatch:

permissions:
  contents: read
  pull-requests: write
  issues: write

jobs:
  filter:
    runs-on: ubuntu-latest
    steps:
      - uses: STWPluto05/pr-filter@main
```

Fatto. Alla prossima PR vedrai un'etichetta (`pr-filter: ok`, `pr-filter: needs-review` o `pr-filter: likely-spam`)
e un commento come questo:

> ### PR Filter: punteggio 0/100
> 🚫 **Probabilmente non pronta.** Se è un contributo in buona fede, sistemare i punti qui sotto aiuta molto i maintainer.
>
> | | Regola | Punti | Dettaglio |
> |---|---|---|---|
> | ❌ | `linked-issue` | -10 | Nessuna issue collegata (es. "Fixes #123"). |
> | ❌ | `description` | -20 | Descrizione vuota. |
> | ❌ | `account-age` | -20 | Account GitHub creato 3 giorni fa. |
> | ❌ | `title` | -10 | Titolo generico ("Update README.md"). |
> | … | | | |

Ogni mattina (e quando lo lanci a mano da *Actions → PR Filter → Run workflow*) il riepilogo del job
contiene la classifica di tutte le PR aperte, dalla più promettente alla peggiore.

> Consiglio: per la prima settimana usa `dry-run: 'true'` e guarda i risultati nel log, poi decidi le soglie.

## Le regole

Si parte da **50 punti**; il risultato è limitato tra 0 e 100.

| Regola | Cosa controlla | Punti |
|---|---|---|
| `linked-issue` | La PR cita una issue (`Fixes #12`, `closes owner/repo#3`, link a una issue, `#12`) | +15 sì / −10 no |
| `description` | Descrizione vuota / template lasciato vuoto / troppo corta / presente | −20 / −15 / −10 / +5 |
| `size` | Righe e file modificati. Oltre `max-lines` o `max-files` è "enorme" | +5 se ≤ 50 righe, −15 se enorme |
| `author` | Rapporto dell'autore col progetto | +20 team, +15 ha già contribuito, −5 primo contributo |
| `account-age` | Età dell'account GitHub | −20 se < 7 giorni, −10 se < `new-account-days` |
| `title` | Titoli generici come "Update README.md", "Patch 1", "fix" / titolo < 10 caratteri | −10 / −5 |
| `branch` | Branch `patch-N` (creato dall'editor web) o `main`/`master` del fork | −5 |
| `trivial-docs` | Nuovo contributore che cambia ≤ 10 righe solo di documentazione | −15 |
| `sensitive-files` | Un esterno modifica workflow, lockfile, Dockerfile, script | −5 e mai "ok" automatico |
| `tests` | Codice modificato (≥ 50 righe) senza toccare i test / test inclusi | −5 / +5 |
| `mass-deletion` | Un esterno toglie ≥ 300 righe e 5 volte più di quante ne aggiunge | −15 e mai "ok" automatico |
| `suspicious-content` | Caratteri invisibili o di controllo del testo ("Trojan Source"), link accorciati, parole da spam (casino, airdrop, free followers…) | −25 |
| `binary-files` | Un esterno aggiunge eseguibili o archivi (.exe, .jar, .zip, .so…) | −15 e mai "ok" automatico |
| `conflicts` | La PR ha conflitti con il branch principale | −5 |
| `author-open-prs` | Un esterno ha più di `max-open-per-author` PR aperte (invio in massa) | −10 |
| `draft` | PR in bozza | solo informativo |

**Verdetto**

- punteggio ≥ `ok-threshold` (60) → `ok`
- punteggio < `spam-threshold` (25) → `likely-spam`
- in mezzo → `needs-review`

**Protezioni contro i falsi positivi**

- Chi ha già contribuito al progetto (o fa parte del team) non viene **mai** marcato come spam.
- Bot (es. dependabot) e utenti in `trusted-users` non ricevono penalità.
- Il commento è cortese e invita a migliorare la PR: un nuovo contributore in buona fede non viene accusato.

## Opzioni

| Input | Default | Descrizione |
|---|---|---|
| `mode` | `auto` | `single` su eventi PR, `rank` su cron/manuale. Puoi forzarlo. |
| `ok-threshold` | `60` | Punteggio minimo per "ok". |
| `spam-threshold` | `25` | Sotto questo valore: "likely-spam". |
| `max-lines` | `1000` | Righe oltre le quali la PR è enorme. |
| `max-files` | `50` | File oltre i quali la PR è enorme. |
| `min-description` | `30` | Caratteri minimi della descrizione (template escluso). |
| `new-account-days` | `30` | Sotto questa età un account è "nuovo". |
| `trusted-users` | | Utenti fidati, separati da virgola. |
| `label-prefix` | `pr-filter` | Prefisso delle etichette. |
| `comment` | `true` | Pubblica/aggiorna il commento con il rapporto. |
| `close-spam` | `false` | Chiude in automatico le PR "likely-spam" (non le bozze). |
| `dry-run` | `false` | Calcola tutto, non scrive nulla. |
| `max-open-per-author` | `5` | PR aperte oltre le quali scatta "invio in massa". |
| `fail-on-spam` | `false` | Fa fallire il job sulle PR "likely-spam" (per renderlo un controllo obbligatorio). |
| `max-prs` | `100` | Modalità rank: quante PR aperte valutare. |
| `apply-in-rank` | `false` | Modalità rank: applica etichette e commenti a tutte. |

Output: `score`, `verdict` (modalità single; `skipped` se la PR è già chiusa), `count` e `spam-count` (modalità rank).

## Affidabilità

- **Nuovi tentativi automatici** su errori di rete, timeout, errori 5xx e limiti di frequenza di GitHub (rispetta `Retry-After` e `X-RateLimit-Reset`; se l'attesa supera un minuto si ferma con un messaggio chiaro invece di bloccare il job).
- **Timeout** di 20 secondi su ogni richiesta.
- **Configurazione validata** all'avvio: un valore sbagliato (es. `ok-threshold: tanto` o soglia spam più alta di quella ok) ferma il job con un errore che dice cosa correggere.
- **Regole isolate**: se una regola fallisce per dati inattesi viene segnata come "non valutata" e le altre continuano.
- **Passi indipendenti**: se manca un permesso (es. etichette), il commento viene comunque pubblicato e il log spiega quale permesso aggiungere.
- **PR chiuse, unite o bloccate** vengono saltate; account eliminati gestiti.
- **Modalità rank in parallelo** (4 PR alla volta) con riuso dei dati già letti, per restare lontani dai limiti API.

## Provarlo in locale

```bash
# classifica delle PR aperte di un repo pubblico (sola lettura)
GITHUB_TOKEN=ghp_... node src/cli.js owner/repo
# dettaglio di una PR
GITHUB_TOKEN=ghp_... node src/cli.js owner/repo 123
```

Senza token funziona lo stesso sui repo pubblici, ma GitHub concede solo 60 richieste l'ora.

## Test

```bash
node --test
```

41 test, senza rete: ogni regola, i casi limite, il client GitHub (tentativi, timeout, limiti API) e l'action completa contro un finto server GitHub.

## Sicurezza

Il workflow usa `pull_request_target` così funziona anche per le PR aperte da fork (con `pull_request`
il token sarebbe in sola lettura e non si potrebbero mettere etichette). È sicuro perché l'action **non fa
checkout e non esegue il codice della PR**: legge solo titolo, descrizione, elenco dei file e dati pubblici
dell'autore. Non aggiungere uno step `actions/checkout` con `ref: ${{ github.event.pull_request.head.sha }}`
a questo workflow.

## Limiti noti

- Le regole sono euristiche: servono a ordinare la coda, non a sostituire la revisione umana.
- Il riconoscimento dei titoli generici è pensato per l'inglese (la lingua della maggior parte delle PR).
- Nei repo privati i minuti di GitHub Actions oltre la quota gratuita sono a pagamento; nei repo pubblici sono gratis.

## Struttura

```
action.yml          definizione dell'action
src/rules.js        regole e punteggio (funzioni pure)
src/github.js       client REST minimo
src/core.js         analisi di una PR e applicazione del risultato
src/report.js       commento e classifica
src/main.js         entrypoint dell'action
src/cli.js          prova in locale
test/               test con node:test
examples/workflow.yml
```
