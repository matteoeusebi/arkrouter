# Configuration / Configurazione

**English.** Start without a file. `arkrouter setup` reads Orca's installed agents and model lists. Automatic mode tries medium and high effort first, then other supported levels, up to two per agent. It asks for a different reviewer family only when both agents have usable models. It does not invent models, assume a plan size, or add an API budget.

**Italiano.** Inizia senza file. `arkrouter setup` legge da Orca gli agenti installati e i modelli disponibili. La modalità automatica prova prima i livelli medio e alto, poi gli altri supportati, fino a due per agente. Richiede una famiglia diversa per la revisione solo quando entrambi gli agenti hanno modelli utilizzabili. Non inventa modelli, non presume un piano e non aggiunge un budget API.

## Custom catalog / Elenco personalizzato

Run `arkrouter where` to find the folder. To replace discovery, save [this example](../config.example.json) as `config.json` there. Replace the model and effort with ones shown by `arkrouter setup` **before** saving. The worker checks for changes every 30 seconds. Back up an existing file before editing it.

Usa `arkrouter where` per trovare la cartella. Per sostituire la scelta automatica, salva [questo esempio](../config.example.json) come `config.json`. **Prima** di salvarlo, inserisci modello e livello indicati da `arkrouter setup`. Il plugin verifica le modifiche ogni 30 secondi. Conserva una copia del file precedente.

| Setting | English | Italiano |
| --- | --- | --- |
| `arms` | Each entry names an agent, model and effort. Uninstalled agents are filtered out. | Ogni voce indica agente, modello e impegno. Gli agenti non installati vengono esclusi. |
| `rules.differentFamily` | Avoid the writer's family on review. With one family, set false. | Evita la famiglia dell'autore per la revisione. Con una sola famiglia usa false. |
| `rules.rollouts` | False in automatic mode. Existing catalogs without this field retain the earlier Sol, Astra and Fable variants and role restrictions. | Disattivato in modalità automatica. I vecchi elenchi senza questo campo mantengono le varianti Sol, Astra e Fable e le restrizioni per ruolo. |
| `rules.pins` | Map an agent to a model to keep it fixed. | Associa un agente a un modello per mantenerlo fisso. |
| `quota.stopAt` | Stop at this percentage, normally 95. | Interrompi a questa percentuale, normalmente 95. |
| `credits`, `quota.extraUsage` | Empty by default. Leave empty to avoid enabling API budgets or extra usage. | Vuoti in origine. Lasciali vuoti per non attivare budget API o consumi extra. |
| `history.path` | Optional absolute path to a JSONL history. Never write secrets in it. | Percorso assoluto facoltativo di un registro JSONL. Non inserirvi segreti. |
| `history.orcaDb` | Set to `"off"` to skip the local orchestration database. | Usa `"off"` per non leggere la banca dati locale delle attività. |

## Storage / Archivio

- macOS: `~/Library/Application Support/arkrouter`
- Linux: `$XDG_DATA_HOME/arkrouter` or / oppure `~/.local/share/arkrouter`
- Windows: `%APPDATA%\arkrouter`

`ARKROUTER_HOME` changes the folder for the CLI and worker. Set it for both. Model lists for configured upgrades are cached separately in the OS cache directory. Keep the folder private: another process running as you can change the log. On Windows use account permissions, not Unix mode bits.

`ARKROUTER_HOME` cambia la cartella per la riga di comando e per il plugin. Impostala per entrambi. Gli elenchi per gli aggiornamenti dei modelli configurati sono conservati nella cache del sistema. Proteggi la cartella: un processo con i tuoi permessi può cambiare il registro. Su Windows usa le autorizzazioni dell'account, non i permessi Unix.
