# Testing / Test

From the repository root, run one command at a time. Use a disposable account or home folder, not real routing data. Orca tests execute plugin code with your permissions. On Linux use `orca-ide`.

Dalla cartella del progetto esegui un comando alla volta. Usa un account o una cartella temporanea, non i dati di utilizzo reali. I test di Orca eseguono il codice del plugin con i tuoi permessi. Su Linux usa `orca-ide`.

```sh
npm ci
node --test --test-concurrency=4
orca plugin test .
orca plugin validate .
orca plugin check .
```

Node tests the core and CLI. Orca also mounts the worker and the panel. The discovery tests simulate no agents, either subscription by itself and both together. Do not use live benchmark runs as smoke tests: they start workers.

Node verifica motore e comandi. Orca prova anche il plugin e il pannello. I test simulano nessun agente, ciascun abbonamento da solo ed entrambi insieme. Non usare prove comparative reali come verifica rapida: avviano agenti.

## Compatibility / Compatibilità

Run `node tools/replay-routes.mjs --data COPY --src SOURCE --json` twice, changing only the source directory. Use a private copy of the log and config. The replay reads local Orca usage, job records and optional pi spending. It rebuilds scores every two hours, not after every choice. It cannot reconstruct every flag or measure whether one choice was better. Never commit the inputs or results.

Esegui due volte lo stesso comando cambiando solo la cartella dei sorgenti. Usa una copia privata del registro e della configurazione. La simulazione legge consumi di Orca, attività locali e spese di pi, se presenti. Ricalcola i punteggi ogni due ore, non dopo ogni scelta. Non ricostruisce tutte le opzioni e non misura la qualità delle scelte. Non inserire dati o risultati nel repository.
