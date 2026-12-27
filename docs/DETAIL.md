![On the left, the global memory library with its three tabs and entries: a locked organized entry feeds through an arrow into the system prompt at the top of the session on the right, while entries the model records itself go to Pending and become organized only after review](preview.svg)

**Long-term memory shared across sessions and profiles.** Memories live on this machine under `$DSH_HOME/storages/global_memory/`, shared by every profile; only organized entries are injected into the system prompt (as a context message on the first step in Chat mode).

**How to use it:**

- **Remember** under a reply saves that reply straight into organized memory.
- **Global Memory** in the sidebar lets you browse, search, edit, lock and archive entries across the three layers, and add one by hand.
- **Plugins → Global Memory → Settings** changes behavior switches and the category table, and imports or exports a backup; Overview is this tab.

**Defaults and limits:** Auto-write (letting the model decide what to remember) and auto-recall are off by default, so only your Remember click or a manual add writes organized entries; what the model records lands in Pending first. AI organize sends pending and organized entries to the model you pick. Turning the plugin off stops the memory tools and injection; stored content stays on disk.
