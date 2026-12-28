# Arkrouter

[English guide](../README.md) | [Guida italiana](../README.it.md) | [Configuration / Configurazione](../docs/DESIGN.md) | [Testing / Test](testing.md)

The CLI and the plugin worker use the same router. Orca supplies installed agents, models and usage. The router applies rules and quota limits before comparing past results. It reserves estimated usage for a new job, then links the actual launch and outcome. A dry run makes no reservation.

La riga di comando e il plugin usano lo stesso motore. Orca indica agenti installati, modelli e consumi. Il motore applica regole e limiti prima di confrontare gli esiti passati. Riserva la quota stimata per un nuovo compito e collega l'avvio al risultato. La simulazione non riserva quota.

## Reading the code / Guida al codice

- `src/core/discovery.mjs`: first use / primo utilizzo
- `src/core/router.mjs`, `quota.mjs`, `bandit.mjs`: choices, limits and scores / scelte, limiti e punteggi
- `src/core/store.mjs`, `jobs.mjs`: local events and evidence / eventi e riscontri locali
- `src/worker`, `src/panel`: Orca hooks, MCP and sidebar / integrazione con Orca, MCP e barra laterale
- `bin/arkrouter.mjs`: commands / comandi

## How to read a score / Come leggere un punteggio

The score is an estimate for a role and size, not a probability of success on your specific job. Recent results count more. By default, evidence halves in weight every 14 days and expires after 30. A finish alone does not prove good work. Comparisons against manual choices have not been run.

Il punteggio è una stima per ruolo e dimensione, non la probabilità di riuscita del tuo compito. I risultati recenti pesano di più. Di norma il peso si dimezza ogni 14 giorni e scade dopo 30. Completare un compito non basta a dimostrarne la qualità. Non abbiamo eseguito confronti con scelte manuali.
