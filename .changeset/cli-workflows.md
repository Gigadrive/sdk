---
'gigadrive': minor
---

Add `gigadrive workflows`: list the workflows of an environment and their runs, print a run with its steps, start a run, and cancel, retry or send an event to one. `gigadrive login` now asks for the workflow scopes, and leaves out scopes that the sign-in server does not know yet. The JSON that `gigadrive queues`, `gigadrive logs` and `gigadrive workflows` print no longer lets a text of the application control the terminal.
