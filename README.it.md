# Arkrouter

[English](README.md)

Arkrouter è un plugin non ufficiale per Orca. Prima di avviare un agente propone quale programma, modello e livello di impegno usare. Spiega la scelta in base alla quota residua, alle regole e agli esiti recenti di compiti simili. Non abbiamo ancora confrontato i risultati con quelli di una scelta manuale.

## Installazione da una cartella

1. Installa Orca con la sua riga di comando, Node.js 22.15 o più recente e almeno uno tra Claude Code e Codex. Accedi al tuo account. Verifica che `orca agent installed` mostri il programma. Su Linux usa `orca-ide` al posto di `orca`.
2. Nella cartella del plugin esegui `orca plugin install .`. Leggi i permessi richiesti e, se ti fidi del codice, esegui il comando di approvazione indicato da Orca. Il plugin ha i permessi del tuo utente. Non servono compilazione, chiavi API, pi o installazioni con npm.
3. Conserva la cartella per la riga di comando. Aggiungi la sottocartella `bin` al PATH oppure sostituisci `arkrouter` con `node bin/arkrouter.mjs` dalla cartella del plugin. Su Windows puoi usare anche `bin\arkrouter.cmd`.

## Primo utilizzo

Apri Arkrouter nella barra laterale oppure esegui:

```sh
arkrouter setup --lang it
arkrouter status --lang it
arkrouter route --role writer --level M --dry-run --lang it
```

La guida mostra le opzioni disponibili senza scrivere la configurazione o avviare agenti. Per ciascun programma rilevato usa il modello predefinito di Orca oppure il primo con livelli di impegno noti. S, M e L indicano la dimensione del compito. La simulazione non riserva quota.

Per esempio, potresti vedere `--agent codex --model gpt-6.2-sol --effort medium`. Seguono due righe sulla quota e sul punteggio. Per avviare davvero un agente, da un coordinatore Orca usa `arkrouter start --role writer --level M --spec-file task.md --worktree current` con il tuo file di istruzioni. L'avvio usa il tuo account.

**Orca non consente ai plugin di cambiare il modello di un agente avviato come chat.** Chiedi al coordinatore di usare `arkrouter start` oppure di chiamare prima `route` e passare tutte e tre le opzioni a Orca. Dagli le [istruzioni per il coordinatore](skills/arkrouter/SKILL.md). Può chiamare `route` anche tramite MCP locale. Il solo controllo all'avvio non basta.

## Dati e limiti

- La configurazione automatica usa programmi, modelli e consumi indicati da Orca, senza crediti API. Un programma installato non garantisce l'accesso a ogni modello. Una quota ignota non è gratuita. Se tutte le quote utilizzabili raggiungono la soglia (di norma il 95%), Arkrouter può non proporre nulla. Non impedisce gli avvii manuali.
- Per collegare le attività ai risultati legge compiti e resoconti locali di Orca, metadati delle sessioni, consumi e cronologia Git. Elabora localmente etichette delle richieste e opzioni di avvio. Registra identificativi, nomi dei chiamanti, scelte, riserve ed esiti, non le richieste complete. Registro, punteggi e quote restano sul computer. Altri processi locali possono raggiungere MCP su `127.0.0.1:47632`.
- Orca e gli agenti continuano a contattare i fornitori. Una configurazione personalizzata può leggere registri degli agenti e un file storico, consultare GitHub per i controlli automatici o usare modelli a pagamento. Le prove comparative e i controlli dei crediti possono costare. La configurazione automatica non li esegue.
- `arkrouter where` indica dove si trovano i dati. Se esiste `config.json`, il suo elenco sostituisce quello automatico. Vedi [configurazione](docs/DESIGN.md), [wiki](wiki/overview.md) e [test](wiki/testing.md). Su Linux e Windows la scelta funziona, ma non è possibile verificare chi registra voti manuali o usa `credits set`, `resets note` e `resets used`. Queste operazioni vengono rifiutate. Con `record --limit` puoi impostare una pausa fino a cinque ore, ma non abbreviare o terminare una pausa esistente.

[Licenza MIT](LICENSE)
