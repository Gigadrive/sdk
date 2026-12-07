---
'gigadrive': patch
---

`gigadrive login` now asks for every Network API permission a developer uses, except the AI Gateway governance ones, which need an application-bound client. Before, `gigadrive domains` always failed with "Insufficient scope", and API keys minted with the CLI's sign-in could not carry scopes such as `network:queues:read` ("exceeds your own access"), even for an organization owner. Existing sign-ins keep their old permissions until you run `gigadrive login` again; a command that hits a missing permission now says so.
