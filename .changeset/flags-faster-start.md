---
'@gigadrive/sdk': minor
---

The first flag decision of a new process is faster:

- A Function gets its rules with one request instead of two. It sends its own ID and secret, and asks for a token only when the API wants one.
- Rules are checked in about half of the time, which shows with thousands of flags. What is accepted and refused stays the same.
