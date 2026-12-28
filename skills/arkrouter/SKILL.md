---
name: arkrouter
description: Choose an agent, model and effort before starting a worker in Orca.
---

# Arkrouter

Orca cannot change a chat worker's model after it starts. Before each new worker, use one of these paths, not both:

1. Run `arkrouter start --role writer --level M --spec-file task.md --worktree current` with the actual task, role, size and worktree. It routes and starts once. If the exit code is 3, check the printed request before retrying: the worker may already be running.
2. Call the MCP tool `route` or run `arkrouter route --role writer --level M`. Pass the returned `--agent`, `--model` and `--effort` unchanged to Orca's worker-start command. Include `Role: writer. Route: <route id>` in the task using the real role and route ID.

For reviews, pass `--after <writer dispatch>` where known. Use `--retry-of` for a failed job and `--rework-of` for a revision. Report quota warnings. If no option is available, tell the user why instead of silently switching to a paid agent.

## Italiano

Orca non può cambiare il modello di una chat già avviata. Prima di ogni avvio scegli una sola strada: usa `arkrouter start` con compito, ruolo, dimensione e cartella corretti oppure chiama prima `route` e passa a Orca le tre opzioni restituite senza modificarle. Indica ruolo e identificativo della scelta nel compito con la sintassi `Role: writer. Route: <route id>`, sostituendo i valori di esempio. Se `start` termina con codice 3, controlla la richiesta prima di riprovare: l'agente potrebbe essere già partito.

Per una revisione indica il compito di chi ha scritto il codice con `--after`. Usa `--retry-of` dopo un errore e `--rework-of` per una correzione. Segnala gli avvisi sulla quota. Se non ci sono opzioni, spiega il motivo senza passare di nascosto a un servizio a pagamento.
